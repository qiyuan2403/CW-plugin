import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";

const root = process.cwd();

function createInteractiveMockEnv(host, width = 1024) {
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const docListeners = new Map();
  const byId = new Map();

  const makeEl = (tag = "div", id = "") => {
    const classes = new Set();
    const attrs = new Map();
    let _html = "";
    const el = {
      tagName: tag.toUpperCase(),
      id,
      value: "",
      checked: false,
      textContent: "",
      style: {},
      dataset: {},
      children: [],
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (x, f) => { const on = f !== undefined ? !!f : !classes.has(x); on ? classes.add(x) : classes.delete(x); return on; },
        contains: (x) => classes.has(x),
      },
      get innerHTML() { return _html; },
      set innerHTML(v) {
        _html = String(v || "");
        // Register known slot/element IDs mentioned in HTML so querySelector("#...") can read & update them!
        for (const m of _html.matchAll(/\bid="([^"]+)"/g)) {
          const cid = m[1];
          if (!byId.has(cid)) {
            const subTag = cid === "pi-input" || cid === "pi2-play-input" ? "textarea" : "div";
            byId.set(cid, makeEl(subTag, cid));
          }
          // Extract immediate slot inner HTML for inspection if simple wrapper
          const re = new RegExp(`<div id="${cid}"[^>]*>([\\s\\S]*?)<\\/div>`);
          const sm = _html.match(re);
          if (sm && cid.endsWith("-slot")) byId.get(cid)._slotHtml = sm[1];
        }
      },
      setAttribute: (k, v) => { attrs.set(k, String(v)); if (k === "id") { el.id = String(v); byId.set(String(v), el); } },
      getAttribute: (k) => attrs.get(k) ?? null,
      appendChild(c) { el.children.push(c); if (c?.id) byId.set(c.id, c); return c; },
      insertBefore(c) { el.children.push(c); if (c?.id) byId.set(c.id, c); return c; },
      insertAdjacentHTML: (_pos, h) => { _html += String(h || ""); },
      remove: () => {},
      focus: () => { globalThis.document.activeElement = el; },
      contains: (other) => other === el || el.children.includes(other) || Boolean(other?._inRoot) || (other?.id && byId.has(other.id)),
      closest: (sel) => (el._matchSel === sel ? el : null),
      querySelector: (sel) => {
        if (sel.startsWith("#")) {
          const idKey = sel.slice(1);
          if (!byId.has(idKey)) byId.set(idKey, makeEl(idKey === "pi-input" ? "textarea" : "div", idKey));
          return byId.get(idKey);
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    if (id) byId.set(id, el);
    return el;
  };

  const addL = (ev, fn) => { if (!docListeners.has(ev)) docListeners.set(ev, []); docListeners.get(ev).push(fn); };
  const rmL = (ev, fn) => { if (docListeners.has(ev)) docListeners.set(ev, docListeners.get(ev).filter((x) => x !== fn)); };

  const appEl = makeEl("div", "app");
  const modeBtn = makeEl("button", "mode-toggle");
  appEl.appendChild(modeBtn);
  const headEl = makeEl("head");
  const bodyEl = makeEl("body");

  globalThis.window = { CWPluginHost: host, innerWidth: width, addEventListener: addL, removeEventListener: rmL };
  globalThis.document = {
    head: headEl,
    body: bodyEl,
    activeElement: null,
    createElement: (t) => makeEl(t),
    getElementById: (id) => byId.get(id) || makeEl("div", id),
    querySelector: (sel) => (sel.startsWith("#") ? (byId.get(sel.slice(1)) || null) : null),
    querySelectorAll: () => [],
    addEventListener: addL,
    removeEventListener: rmL,
  };

  const fireClick = async (sel, setupFn) => {
    const btn = makeEl("button");
    btn._inRoot = true;
    btn._matchSel = sel;
    setupFn?.(btn);
    for (const fn of docListeners.get("click") || []) {
      await fn({ target: btn, stopPropagation: () => {}, preventDefault: () => {} });
    }
  };

  const cleanup = () => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  };

  return { byId, fireClick, cleanup };
}

test("Wave4-1: Zero white-space:pre-wrap indentation leak in playtest & chat .pi2-user bubbles", async () => {
  const storage = createMemoryStorageHAL();
  const kernel = createKernel({
    storage,
    aiDriver: async () => ({ output: "『哼，才不是笨蛋呢。』" }),
  });
  const card = await kernel.cards.create({ name: "测试角色", first_mes: "『你好。』" });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const env = createInteractiveMockEnv(host, 390);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 30));

    // CSS rule must use white-space:normal on .pi2-user and .pi2-pre for leaf text
    const styleNode = globalThis.document.head.children.find((c) => c.id === "pi-workspace-style");
    assert.ok(styleNode?.textContent.includes(".pi2-user{"), "style must define .pi2-user");
    assert.ok(styleNode.textContent.includes("white-space:normal") && styleNode.textContent.includes(".pi2-pre{white-space:pre-wrap"), "outer bubble must be white-space:normal with .pi2-pre leaf");

    // Chat user message bubble (rendered incrementally into #pi2-chat-scroll and on full render into #pi2-primary)
    await pi.runTurn("真是个笨蛋");
    const chatScrollHtml = env.byId.get("pi2-chat-scroll").innerHTML;
    assert.ok(chatScrollHtml.includes('<div class="pi2-pre">真是个笨蛋</div>'), "chat .pi2-user must wrap exact text in .pi2-pre without surrounding newlines");

    // Playtest user floor bubble
    await pi.playtest.sendUserMessage("真是个笨蛋");
    await env.fireClick("[data-pi-nav]", (b) => { b.dataset.piNav = "play"; });
    const playHtml = env.byId.get("pi2-primary").innerHTML;
    assert.ok(playHtml.includes('class="pi2-play-user-row"'), "playtest user floor must use compact outer row");
    assert.ok(playHtml.includes('<div class="pi2-user" style="padding:7px 12px;max-width:100%;width:fit-content;"><div class="pi2-pre">真是个笨蛋</div></div>'), "playtest user bubble must contain ONLY tight .pi2-pre leaf with zero template indentation");
    assert.ok(!playHtml.includes('<div class="pi2-user" data-play-floor='), "meta buttons must live outside .pi2-user bubble");

    host.deactivate("pi-harness");
  } finally {
    env.cleanup();
  }
});

test("Wave4-2: Compaction strips 6k skillCarry/invariants in UI, collapses by default, preserves branch label; auto-edit process collapsed with human digest", async () => {
  let stepCall = 0;
  const mockAiDriver = async (req) => {
    // Compaction summary call (no tools)
    if (!req.tools) return { output: "浓缩摘要：已完成性格收紧与开场白润色。" };
    stepCall++;
    if (stepCall === 1) {
      return {
        output: "",
        toolCalls: [
          { id: "tc_1", name: "batch_read", args: { ops: [{ op: "ls", target: "card" }] } },
          { id: "tc_2", name: "stage_patch", args: { patches: [{ type: "field", field: "personality", value: "克制冷静的侦探" }] } },
        ],
      };
    }
    return { output: "已按要求完成修改。" };
  };

  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage, aiDriver: mockAiDriver });
  const card = await kernel.cards.create({
    name: "侦探卡",
    personality: "初版",
    first_mes: "『案件开始了。』",
    worldInfo: [{ uid: "wb_1", comment: "暗巷线索", keys: ["暗巷"], content: "雨夜的暗巷藏着线索。", enabled: true }],
  });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const env = createInteractiveMockEnv(host, 1024);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 30));

    // Seed a loaded skill node with 6000 chars so compaction builds skillCarry + invBlock
    pi.store.appendNode(pi.store.activeSessionId, {
      role: "tool",
      toolName: "load_skill",
      text: "已激活技能 /skill:test-long-skill",
      uiDetails: { ok: true, name: "test-long-skill", content: "SKILL_SECRET_BODY_" + "X".repeat(2500) },
      statusText: "已加载",
      statusCls: "ok",
    });

    // Run normal auto-edit turn & re-render full chat tree
    await pi.runTurn("请读取并修改性格");
    await env.fireClick("[data-pi-nav]", (b) => { b.dataset.piNav = "chat"; });
    const chatAfterTurn = env.byId.get("pi2-primary").innerHTML;
    // Process group should be collapsed by default (no `open` on .pi2-turn-process) and have human digest + nested raw output details
    const procTagMatch = chatAfterTurn.match(/<details class="pi2-turn-process"[^>]*>/);
    assert.ok(procTagMatch, "must render .pi2-turn-process");
    assert.ok(!/\sopen\b/.test(procTagMatch[0]), "auto-edit .pi2-turn-process must be collapsed by default");
    assert.ok(chatAfterTurn.includes("读取/检索") && chatAfterTurn.includes("写入 1 项修改"), `process digest must be human Chinese: ${chatAfterTurn.slice(0, 600)}`);
    assert.ok(chatAfterTurn.includes("查看原始返回 ("), "raw tool output must be folded inside secondary <details>");

    // Run compaction programmatically (fromUi=false)
    await pi.handleSlashCommand("/compact");
    const pathNodes = pi.store.getActivePath();
    const compactNode = pathNodes.find((n) => n.role === "compact");
    assert.ok(compactNode, "compact node must exist");
    assert.ok(compactNode.text.includes("[跨压缩持续生效技能]") && compactNode.text.includes("SKILL_SECRET_BODY_"), "full text for LLM context must preserve skillCarry");
    assert.ok(compactNode.uiSummary && !compactNode.uiSummary.includes("SKILL_SECRET_BODY_") && !compactNode.uiSummary.includes("[结构化领域不变量"), "uiSummary must strip internal blocks");

    // Re-render and verify compact UI & branch label
    await env.fireClick("[data-pi-nav]", (b) => { b.dataset.piNav = "chat"; });
    const htmlAfterCompact = env.byId.get("pi2-primary").innerHTML;
    const compactDetailsMatch = htmlAfterCompact.match(/<details class="pi2-card compact"[\s\S]*?<\/details>/);
    assert.ok(compactDetailsMatch, "compact node must render as <details class=\"pi2-card compact\">");
    assert.ok(!/\sopen\b/.test(compactDetailsMatch[0].split(">")[0]), "compact node must be collapsed by default");
    assert.ok(!compactDetailsMatch[0].includes("SKILL_SECRET_BODY_") && !compactDetailsMatch[0].includes("[结构化领域不变量") && !compactDetailsMatch[0].includes("[跨压缩持续生效技能]"), "compact UI node must NOT render 6k skillCarry or internal invariants");
    assert.ok(!htmlAfterCompact.includes("分支:compact") && !htmlAfterCompact.includes("· compact"), "compaction must NOT rename branch label from main to compact");

    host.deactivate("pi-harness");
  } finally {
    env.cleanup();
  }
});

test("Wave4-3: Live render-slot sync (syncLiveChrome) updates #pi2-plan-slot & #pi2-topbar-slot while #pi-input is focused, and auto-completes/collapses planSteps on turn completion", async () => {
  let stepCall = 0;
  const mockAiDriver = async () => {
    stepCall++;
    if (stepCall === 1) {
      return {
        output: "",
        toolCalls: [
          {
            id: "tc_plan",
            name: "workspace_act",
            args: {
              op: "update_plan",
              steps: [
                { step: "梳理性格反差", status: "completed" },
                { step: "重写 personality 字段", status: "in_progress" },
              ],
            },
          },
          {
            id: "tc_patch",
            name: "stage_patch",
            args: { patches: [{ type: "field", field: "personality", value: "外冷内热的修表匠" }] },
          },
        ],
      };
    }
    return { output: "性格字段已更新完毕。" };
  };

  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage, aiDriver: mockAiDriver });
  const card = await kernel.cards.create({ name: "修表匠", personality: "旧设定", first_mes: "『滴答。』" });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const env = createInteractiveMockEnv(host, 1024);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 30));

    // Focus #pi-input BEFORE running turn (simulates user pressing Enter inside #pi-input!)
    const piInput = env.byId.get("pi-input");
    assert.ok(piInput, "#pi-input must exist");
    piInput.focus();
    assert.equal(globalThis.document.activeElement, piInput);

    await pi.runTurn("把性格改成外冷内热的修表匠");

    // #pi-input must STILL be focused (no full renderAll blur!)
    assert.equal(globalThis.document.activeElement, piInput, "#pi-input must remain focused during live slot sync");

    // #pi2-topbar-slot must have updated to v2 in real time
    const topbarSlot = env.byId.get("pi2-topbar-slot");
    assert.ok(topbarSlot.innerHTML.includes("v2"), `topbar slot must update to v2 live, got: ${topbarSlot.innerHTML}`);

    // Plan steps must auto-complete (2/2) and auto-collapse (▸) on normal turn completion!
    const planSlot = env.byId.get("pi2-plan-slot");
    assert.ok(planSlot.innerHTML.includes("改卡步骤 (2/2)"), `plan slot must show (2/2) auto-completed, got: ${planSlot.innerHTML}`);
    assert.ok(planSlot.innerHTML.includes("▸"), "completed planSteps must auto-collapse");
    assert.equal(pi.engine.state.planCollapsed, true);
    assert.ok(pi.engine.state.planSteps.every((s) => s.status === "completed"));

    host.deactivate("pi-harness");
  } finally {
    env.cleanup();
  }
});

test("Wave4-4: Secondary confirmations (#pi2-confirm-sheet) gate UI /compact, play-reset, data-pi-play-del, and play-auto-clinic", async () => {
  let aiInvocations = 0;
  const mockAiDriver = async () => {
    aiInvocations++;
    return { output: `模拟回复 #${aiInvocations}` };
  };

  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage, aiDriver: mockAiDriver });
  const card = await kernel.cards.create({ name: "确认测试卡", first_mes: "『开场白。』" });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const env = createInteractiveMockEnv(host, 390);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 30));

    const confirmSheet = env.byId.get("pi2-confirm-sheet");
    assert.ok(confirmSheet, "#pi2-confirm-sheet must be mounted");
    assert.equal(confirmSheet.classList.contains("open"), false);

    // 1. UI /compact (fromUi: true) opens confirm sheet instead of compacting immediately
    pi.store.appendNode(pi.store.activeSessionId, { role: "user", text: "第一句" });
    pi.store.appendNode(pi.store.activeSessionId, { role: "assistant", text: "第二句" });
    await pi.handleSlashCommand("/compact", { fromUi: true });
    assert.equal(confirmSheet.classList.contains("open"), true, "UI /compact must open #pi2-confirm-sheet");
    assert.equal(pi.store.getActivePath().some((n) => n.role === "compact"), false, "must not compact before confirm-ok");
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "confirm-cancel"; });
    assert.equal(confirmSheet.classList.contains("open"), false, "confirm-cancel must close sheet");
    assert.equal(pi.store.getActivePath().some((n) => n.role === "compact"), false, "cancelled /compact must not execute");
    await pi.handleSlashCommand("/compact", { fromUi: true });
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "confirm-ok"; });
    assert.equal(confirmSheet.classList.contains("open"), false);
    assert.equal(pi.store.getActivePath().some((n) => n.role === "compact"), true, "confirm-ok must execute /compact");

    // 2. Prepare 3 playtest floors (opening #0 + user #1 + char #2)
    await pi.playtest.sendUserMessage("你好呀");
    assert.equal(pi.playtest.state.floors.length, 3);
    await env.fireClick("[data-pi-nav]", (b) => { b.dataset.piNav = "play"; });

    // 2a. data-pi-play-del opens confirm sheet, cancel keeps 3 floors, ok deletes floor
    await env.fireClick("[data-pi-play-del]", (b) => { b.setAttribute("data-pi-play-del", "2"); });
    assert.equal(confirmSheet.classList.contains("open"), true, "data-pi-play-del must open confirm sheet");
    assert.equal(pi.playtest.state.floors.length, 3);
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "confirm-cancel"; });
    assert.equal(pi.playtest.state.floors.length, 3);
    await env.fireClick("[data-pi-play-del]", (b) => { b.setAttribute("data-pi-play-del", "2"); });
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "confirm-ok"; });
    assert.equal(pi.playtest.state.floors.length, 2, "confirm-ok must delete playtest floor");

    // 2b. play-reset with floors.length > 1 opens confirm sheet
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "play-reset"; });
    assert.equal(confirmSheet.classList.contains("open"), true, "play-reset with >1 floors must open confirm sheet");
    assert.equal(pi.playtest.state.floors.length, 2);
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "confirm-ok"; });
    assert.equal(pi.playtest.state.floors.length, 1, "confirm-ok must reset playtest back to floor 0");

    // 2c. play-auto-clinic opens confirm sheet and does not invoke AI on cancel
    const callsBeforeClinic = aiInvocations;
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "play-auto-clinic"; });
    assert.equal(confirmSheet.classList.contains("open"), true, "play-auto-clinic must open confirm sheet");
    assert.equal(aiInvocations, callsBeforeClinic, "must not call AI before clinic confirmation");
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "confirm-cancel"; });
    assert.equal(confirmSheet.classList.contains("open"), false);
    assert.equal(aiInvocations, callsBeforeClinic);

    host.deactivate("pi-harness");
  } finally {
    env.cleanup();
  }
});
