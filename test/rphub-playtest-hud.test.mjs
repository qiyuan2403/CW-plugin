import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function createMockBrowserEnv(host, width = 390) {
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const makeEl = () => {
    const el = {
      id: "", className: "", textContent: "", innerHTML: "", value: "", style: {}, dataset: {},
      children: [],
      classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
      setAttribute: () => {}, getAttribute: () => null,
      appendChild(c) { this.children.push(c); return c; },
      remove: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
      querySelector: () => null, querySelectorAll: () => [],
      insertAdjacentHTML: () => {},
    };
    return el;
  };
  globalThis.window = { CWPluginHost: host, innerWidth: width, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = {
    head: makeEl(),
    body: makeEl(),
    activeElement: null,
    createElement: makeEl,
    querySelector: () => null,
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return () => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  };
}

test("Playtest-1: RP-Hub playtest engine assembles 7-position worldbook, extracts <cot> & <ui_template_updates>, sanitizes HTML, and 0-token hot-refreshes regex", async () => {
  let aiCallCount = 0;
  let capturedReq = null;
  const mockAiDriver = async (req) => {
    aiCallCount++;
    capturedReq = req;
    return {
      think: "[设定与信息边界] 只露日常表象，不泄底铁皮箱。",
      output: "【1995年11月03日 18时】\n\n『半斤酱油一块二。』<div onclick=\"alert(1)\" style=\"padding:8px;\">账单小票</div><script>evil()</script>\n<ui_template_updates>{\"trust\":12}</ui_template_updates>",
      usage: { input: 600, output: 120, total: 720 },
    };
  };

  const kernel = createKernel({ storage: createMemoryStorageHAL(), aiDriver: mockAiDriver });
  const card = await kernel.cards.create({
    name: "孟春苗",
    personality: "杂货铺掌柜",
    first_mes: "『{{user}}来了。』",
    uiTemplates: [{ id: "tpl_status", name: "状态栏", enabled: true, initialVariableState: { trust: 5, location: "杂货铺" } }],
    worldInfo: [
      { uid: "wb_sys", comment: "顶层规则", keys: ["顶层"], content: "SYS_TOP_RULE", constant: true, preventRecursion: true, position: "system_top", order: 1, enabled: true },
      { uid: "wb_box", comment: "铁皮箱伏笔", keys: ["铁皮箱"], content: "AT_DEPTH_BOX_SECRET", constant: false, preventRecursion: true, position: "at_depth", depth: 1, order: 10, enabled: true },
    ],
    regexScripts: [
      { id: "rx_q", scriptName: "对白高亮", findRegex: "/『([^』]*?)』/g", replaceString: "<span class='q-old'>『$1』</span>", placement: [2], disabled: false, markdownOnly: true, promptOnly: false },
    ],
  });

  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const cleanupEnv = createMockBrowserEnv(host, 390);
  try {
    new Function(fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8"))();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));

    pi.playtest.state.config.userName = "周平";
    await pi.playtest.resetSession(card);
    assert.equal(pi.playtest.state.floors.length, 1);
    assert.ok(pi.playtest.state.floors[0].versions[0].renderedHtml.includes("『周平来了。』"));
    assert.ok(pi.playtest.state.floors[0].versions[0].renderedHtml.includes("q-old"));

    const turn = await pi.playtest.sendUserMessage("周平指了指柜台下的铁皮箱。");
    assert.equal(turn.ok, true);
    assert.equal(aiCallCount, 1);
    assert.ok(capturedReq.messages[0].content.includes("SYS_TOP_RULE"), "system_top worldbook must assemble at top");
    assert.ok(capturedReq.messages.some((m) => String(m.content || "").includes("AT_DEPTH_BOX_SECRET")), "at_depth worldbook must trigger on 铁皮箱");

    // Verify <ui_template_updates> merged and stripped from prose, and XSS stripped
    assert.equal(pi.playtest.state.uiVars.tpl_status.trust, 12);
    assert.equal(pi.playtest.state.uiVars.tpl_status.location, "杂货铺");
    const v1 = pi.playtest.state.floors[2].versions[0];
    assert.ok(!v1.text.includes("ui_template_updates"));
    assert.ok(!v1.renderedHtml.includes("<script") && !v1.renderedHtml.includes("onclick="), "XSS tags/attrs must be stripped");
    assert.ok(v1.think.includes("信息边界"));

    // Regex-only card edit must hot-refresh renderedHtml in 0 LLM calls!
    const nextData = structuredClone((await kernel.cards.read(card.id)).data);
    nextData.regexScripts[0].replaceString = "<span class='q-new-hot'>『$1』</span>";
    const updatedCard = await kernel.cards.commit(card.id, 1, nextData, { reason: "regex-tweak" });
    await pi.playtest.onCardCommitted(updatedCard, ["regexScripts"]);
    assert.equal(aiCallCount, 1, "regex hot-reload must make 0 LLM calls");
    assert.ok(pi.playtest.state.floors[2].versions[0].renderedHtml.includes("q-new-hot"), "existing floors must hot-refresh regex immediately");

    host.deactivate("pi-harness");
  } finally {
    cleanupEnv();
  }
});

test("Playtest-2: @play pointer stays lightweight (zero prose/think pre-dump) & Agent auto-replays <2/2> comparison after patching card", async () => {
  let agentStep = 0;
  let playGenCount = 0;
  const mockAiDriver = async (req) => {
    // Distinguish Agent call (has tools) vs Playtest call (no tools)
    if (Array.isArray(req.tools) && req.tools.length) {
      agentStep++;
      if (agentStep === 1) {
        // Verify @play:2 did NOT stuff the playtest prose or thinking into user message!
        const lastUserMsg = [...req.messages].reverse().find((m) => m.role === "user");
        assert.ok(!String(lastUserMsg.content).includes("LEAKY_SECRET_TEXT"), "playtest prose must NOT be pre-dumped into prompt");
        assert.ok(!String(lastUserMsg.content).includes("SECRET_THINKING_TRACE"), "playtest thinking must NOT be pre-dumped into prompt");
        return {
          output: "",
          toolCalls: [{
            id: "tc_read_play",
            name: "batch_read",
            args: { ops: [{ op: "playtest", target: "floor", index: 2, field: "both" }] },
          }],
        };
      }
      if (agentStep === 2) {
        // Tool response must now contain both prose and think because Agent explicitly requested field:"both"
        const toolMsg = req.messages.find((m) => m.role === "tool");
        assert.ok(toolMsg.content.includes("LEAKY_SECRET_TEXT") && toolMsg.content.includes("SECRET_THINKING_TRACE"));
        return {
          output: "",
          toolCalls: [{
            id: "tc_patch",
            name: "stage_patch",
            args: { patches: [{ type: "field", field: "personality", value: "守口如瓶的掌柜，初问绝不泄底。" }] },
          }],
        };
      }
      return { output: "已根据思考链定位泄底原因并收紧设定。" };
    }

    playGenCount++;
    return {
      think: playGenCount === 1 ? "SECRET_THINKING_TRACE: 设定说直接坦白" : "FIXED_THINKING: 拿腌菜坛挡过去",
      output: playGenCount === 1 ? "『箱子里是假账本 LEAKY_SECRET_TEXT！』" : "『几件旧衣裳罢了，半斤酱油一块二。』",
    };
  };

  const kernel = createKernel({ storage: createMemoryStorageHAL(), aiDriver: mockAiDriver });
  const card = await kernel.cards.create({
    name: "孟春苗",
    personality: "别人一问就全盘托出。",
    first_mes: "『欢迎。』",
  });

  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const cleanupEnv = createMockBrowserEnv(host, 390);
  try {
    new Function(fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8"))();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));

    await pi.playtest.sendUserMessage("这箱子里装了什么？");
    assert.equal(pi.playtest.state.floors.length, 3);
    assert.equal(pi.playtest.state.floors[2].versions.length, 1);

    // User sends complaint via Top-Right HUD with @play:2
    await pi.runTurn("@play:2 这一楼漏底太快了，帮我看看思考链并修掉");

    // Zero-fatigue auto-replay must have attached version 2/2 onto Floor #2 automatically!
    const fl2 = pi.playtest.state.floors[2];
    assert.equal(fl2.versions.length, 2, "autoReplayOnPatch must attach <2/2> comparison version without manual reroll");
    assert.equal(fl2.activeIdx, 1);
    assert.ok(fl2.versions[1].text.includes("几件旧衣裳罢了"));
    assert.equal(fl2.versions[1].cardRev, 2);

    // Verify non-modal HUD CSS contract in plugin source
    const uiSrc = fs.readFileSync(path.join(root, "CW-plugin/src/pi-harness/ui.js"), "utf8");
    assert.ok(uiSrc.includes(".pi2-hud-anchor{position:absolute;top:52px;right:10px;z-index:34;pointer-events:none;"), "top-right HUD wrapper must be non-modal pointer-events:none");

    host.deactivate("pi-harness");
  } finally {
    cleanupEnv();
  }
});
