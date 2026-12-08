import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function createRichMockDom(host, width = 390) {
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const docListeners = new Map();
  const nodesById = new Map();

  const makeNode = (tag = "div", id = "") => {
    const classes = new Set();
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id,
      value: "",
      checked: false,
      textContent: "",
      innerHTML: "",
      style: {},
      dataset: {},
      children: [],
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (x, f) => {
          const on = f !== undefined ? !!f : !classes.has(x);
          on ? classes.add(x) : classes.delete(x);
          return on;
        },
        contains: (x) => classes.has(x),
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === "id") {
          node.id = String(v);
          nodesById.set(node.id, node);
        }
      },
      getAttribute: (k) => attrs.get(k) ?? null,
      appendChild(c) { node.children.push(c); return c; },
      insertBefore(c) { node.children.push(c); return c; },
      insertAdjacentHTML: () => {},
      remove: () => {},
      focus: () => {},
      contains: () => true,
      closest: (sel) => (node._matchSel === sel ? node : null),
      querySelector: (sel) => {
        if (sel.startsWith("#")) {
          const key = sel.slice(1);
          if (!nodesById.has(key)) nodesById.set(key, makeNode("div", key));
          return nodesById.get(key);
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    if (id) nodesById.set(id, node);
    return node;
  };

  const addDocListener = (ev, fn) => {
    if (!docListeners.has(ev)) docListeners.set(ev, []);
    docListeners.get(ev).push(fn);
  };
  const rmDocListener = (ev, fn) => {
    if (docListeners.has(ev)) docListeners.set(ev, docListeners.get(ev).filter((x) => x !== fn));
  };

  const appEl = makeNode("div", "app");
  const modeBtn = makeNode("button", "mode-toggle");
  appEl.appendChild(modeBtn);

  globalThis.window = {
    CWPluginHost: host,
    innerWidth: width,
    addEventListener: addDocListener,
    removeEventListener: rmDocListener,
  };
  globalThis.document = {
    head: makeNode("head"),
    body: makeNode("body"),
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => {
      if (!nodesById.has(id)) nodesById.set(id, makeNode("div", id));
      return nodesById.get(id);
    },
    querySelector: (sel) => (sel.startsWith("#") ? (nodesById.get(sel.slice(1)) || null) : null),
    querySelectorAll: () => [],
    addEventListener: addDocListener,
    removeEventListener: rmDocListener,
  };

  const fireClick = async (sel, setupFn) => {
    const btn = makeNode("button");
    btn._matchSel = sel;
    setupFn?.(btn);
    for (const fn of docListeners.get("click") || []) {
      await fn({ target: btn, stopPropagation: () => {}, preventDefault: () => {} });
    }
  };

  const fireChange = async (id, value) => {
    const el = nodesById.get(id) || makeNode("select", id);
    el.id = id;
    el.value = value;
    for (const fn of docListeners.get("change") || []) {
      await fn({ target: el });
    }
  };

  const cleanup = () => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  };

  return { nodesById, fireClick, fireChange, cleanup };
}

test("Wave5-1: Top bar hides '默认工作区' and 'main' on default single-branch session, and shows series / branch only when active", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cardA = await kernel.cards.create({ name: "樱丘庄", first_mes: "欢迎来到樱丘庄。" });
  let activeCard = cardA;

  const host = createPluginHost(kernel);
  host.attachUI({
    getActiveCard: () => activeCard,
    selectCard: async (id) => { activeCard = await kernel.cards.read(id); return activeCard; },
    toast: () => {},
  });

  const dom = createRichMockDom(host, 390);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 40));

    const primaryHtml = dom.nodesById.get("pi2-primary").innerHTML;
    assert.ok(primaryHtml.includes("樱丘庄 v1"), "top bar must show card name and revision");
    assert.ok(primaryHtml.includes('title="角色卡与对话"'), "hamburger tooltip must be unified to 角色卡与对话");
    assert.ok(!primaryHtml.includes("默认工作区"), "top bar must hide 默认工作区 when on default namespace");
    assert.ok(!primaryHtml.includes("· main"), "top bar must hide main branch when only 1 branch exists");
    assert.ok(!primaryHtml.includes("分支:"), "top bar must not show 分支: on single-branch main");

    // Create and activate a named series workspace -> series prefix appears
    const series = await kernel.workspaces.create("青空物语系列");
    await dom.fireChange("pi2-drawer-ns-select", series.id);
    await new Promise((r) => setTimeout(r, 30));
    const seriesHtml = dom.nodesById.get("pi2-primary").innerHTML;
    assert.ok(seriesHtml.includes("青空物语系列 · 樱丘庄 v1"), "top bar must show series prefix when on non-default series");

    // Fork a second branch -> branch suffix appears
    await pi.handleSlashCommand("/fork 暗黑线");
    const forkedHtml = dom.nodesById.get("pi2-primary").innerHTML;
    assert.ok(forkedHtml.includes("分支:暗黑线"), "top bar must show branch label after /fork");

    host.deactivate("pi-harness");
  } finally {
    dom.cleanup();
  }
});

test("Wave5-2: Clicking data-pi-select-card switches active card & activates/creates Card B's own session WITHOUT mutating Card A's session cardId", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cardA = await kernel.cards.create({ name: "樱丘庄", first_mes: "A开场白" });
  const cardB = await kernel.cards.create({ name: "孟春苗", first_mes: "B开场白" });
  let activeCard = cardA;

  const host = createPluginHost(kernel);
  host.attachUI({
    getActiveCard: () => activeCard,
    selectCard: async (id) => { activeCard = await kernel.cards.read(id); return activeCard; },
    toast: () => {},
  });

  const dom = createRichMockDom(host, 390);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 40));

    const st0 = pi.getState();
    assert.equal(st0.cardId, cardA.id);
    const sessAId = st0.activeSessionId;
    const sessABefore = st0.sessions.find((s) => s.id === sessAId);
    assert.equal(sessABefore.cardId, cardA.id);

    // Click Card B in the left drawer via [data-pi-select-card]
    await dom.fireClick("[data-pi-select-card]", (el) => {
      el.setAttribute("data-pi-select-card", cardB.id);
    });

    const stB = pi.getState();
    assert.equal(stB.cardId, cardB.id, "active card must switch to Card B");
    assert.notEqual(stB.activeSessionId, sessAId, "Card B must NOT hijack Card A's session");
    const sessAAfter = stB.sessions.find((s) => s.id === sessAId);
    assert.equal(sessAAfter.cardId, cardA.id, "CRITICAL: Card A's session cardId must NEVER be overwritten!");
    const sessB = stB.sessions.find((s) => s.id === stB.activeSessionId);
    assert.equal(sessB.cardId, cardB.id, "Card B's newly created session must be bound to Card B");
    assert.equal(pi.playtest.state.cardId, cardB.id, "playtest must sync to Card B");

    // Switch back to Card A via [data-pi-select-card] -> restores Card A's session intact!
    await dom.fireClick("[data-pi-select-card]", (el) => {
      el.setAttribute("data-pi-select-card", cardA.id);
    });

    const stBack = pi.getState();
    assert.equal(stBack.cardId, cardA.id);
    assert.equal(stBack.activeSessionId, sessAId, "switching back to Card A must restore Card A's original session");
    assert.equal(stBack.sessions.find((s) => s.id === sessB.id).cardId, cardB.id, "Card B's session must stay bound to Card B");

    host.deactivate("pi-harness");
  } finally {
    dom.cleanup();
  }
});

test("Wave5-3: Left drawer '本卡对话' shows only active card's sessions while legacy unassigned sessions stay accessible and bindable via data-pi-bind-sess-card", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cardA = await kernel.cards.create({ name: "樱丘庄", first_mes: "A" });
  const cardB = await kernel.cards.create({ name: "孟春苗", first_mes: "B" });
  let activeCard = cardA;

  const host = createPluginHost(kernel);
  host.attachUI({
    getActiveCard: () => activeCard,
    selectCard: async (id) => { activeCard = await kernel.cards.read(id); return activeCard; },
    toast: () => {},
  });

  const dom = createRichMockDom(host, 390);
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 40));

    // Create a session for Card B and a legacy unassigned session
    await pi.createSession({ title: "孟春苗专属调教", cardId: cardB.id, activate: false });
    const legacySess = await pi.createSession({ title: "旧灵感草稿", projectId: null, cardId: null, activate: false });

    // Open sessions drawer
    await dom.fireClick("[data-pi-act]", (el) => { el.dataset.piAct = "open-sessions"; });
    await new Promise((r) => setTimeout(r, 20));

    const drawerHtml = dom.nodesById.get("pi2-sessions-body").innerHTML;
    assert.ok(drawerHtml.includes("我的角色卡"), "drawer must show 我的角色卡 section");
    assert.ok(drawerHtml.includes("本卡对话"), "drawer must show 本卡对话 section");
    assert.ok(drawerHtml.includes("参考资料"), "drawer must expose 1-tap 参考资料 section");
    assert.ok(drawerHtml.includes("更多：自由草稿 (1)"), "drawer footer must surface unassigned legacy sessions count");
    assert.ok(drawerHtml.includes(`data-pi-bind-sess-card="${legacySess.id}"`), "unassigned session must have 归入当前卡 button");

    // Extract #pi2-sess-list block (本卡对话) and confirm it does NOT leak Card B's or unassigned sessions
    const sessListStart = drawerHtml.indexOf('id="pi2-sess-list"');
    const sessListEnd = drawerHtml.indexOf("参考资料", sessListStart);
    const cardSessBlock = drawerHtml.slice(sessListStart, sessListEnd);
    assert.ok(cardSessBlock.includes("樱丘庄"), "本卡对话 must include Card A's session");
    assert.ok(!cardSessBlock.includes("孟春苗专属调教"), "本卡对话 must NOT show Card B's session");
    assert.ok(!cardSessBlock.includes("旧灵感草稿"), "本卡对话 must NOT show unassigned session before binding");

    // Bind legacy unassigned session to Card A via [data-pi-bind-sess-card]
    await dom.fireClick("[data-pi-bind-sess-card]", (el) => {
      el.setAttribute("data-pi-bind-sess-card", legacySess.id);
    });
    await new Promise((r) => setTimeout(r, 20));

    const boundMeta = pi.getState().sessions.find((s) => s.id === legacySess.id);
    assert.equal(boundMeta.cardId, cardA.id, "data-pi-bind-sess-card must bind unassigned session to active card");

    const updatedDrawerHtml = dom.nodesById.get("pi2-sessions-body").innerHTML;
    const updStart = updatedDrawerHtml.indexOf('id="pi2-sess-list"');
    const updEnd = updatedDrawerHtml.indexOf("参考资料", updStart);
    assert.ok(updatedDrawerHtml.slice(updStart, updEnd).includes("旧灵感草稿"), "bound session must now appear under 本卡对话");
    assert.ok(updatedDrawerHtml.includes("更多：自由草稿 (0)"), "unassigned count must drop to 0 after binding");

    host.deactivate("pi-harness");
  } finally {
    dom.cleanup();
  }
});

test("Wave5-4: Built pi-harness-plugin.js unifies terminology and removes legacy 5-tier jargon & card-select bug", () => {
  const built = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
  for (const required of [
    "角色卡与对话",
    "我的角色卡",
    "本卡对话",
    "参考资料与系列",
    "参考资料库与系列分组",
    "同系列",
    "全局通用",
    "允许参考其他系列的角色卡",
    "data-pi-select-card",
    "data-pi-bind-sess-card",
  ]) {
    assert.ok(built.includes(required), `missing unified Wave 5 copy/selector: ${required}`);
  }
  for (const forbidden of [
    "企划与对话记录",
    "企划与设定稿",
    "角色企划组与设定稿",
    "pi2-drawer-card-select",
    "本企划",
    "参考其他企划的角色卡",
  ]) {
    assert.ok(!built.includes(forbidden), `legacy conflicting term/bug still present: ${forbidden}`);
  }
  const uiSrc = fs.readFileSync(path.join(root, "CW-plugin/src/pi-harness/ui.js"), "utf8");
  assert.ok(!uiSrc.includes("默认工作区"), "ui.js must not hardcode 默认工作区");
});
