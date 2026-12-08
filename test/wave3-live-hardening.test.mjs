import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createOpenAiDriver } from "../src/runtime/ai-driver.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { createProductionIdealCore, PI_OPENAI_TOOLS } from "../CW-plugin/src/pi-harness/core.js";
import { normalizeUiTemplate } from "../src/kernel/compat/ui-template.js";
import { buildPagesBundle } from "../scripts/build-pages.mjs";
import { bootWorkshop, bootstrapHostedWorkspace, restorePersistedPlugins } from "../src/app.js";

function makeSseStream(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(c));
      ctrl.close();
    },
  });
}

test("Wave3-Live-1: PI_OPENAI_TOOLS has zero bare empty OBJECT schemas (strict Gemini/Vertex validator)", () => {
  const violations = [];
  function walk(node, pathStr) {
    if (!node || typeof node !== "object") return;
    if (node.type === "object") {
      const props = node.properties;
      if (!props || typeof props !== "object" || Object.keys(props).length === 0) {
        violations.push(pathStr);
      }
    }
    if (node.properties && typeof node.properties === "object") {
      for (const [k, v] of Object.entries(node.properties)) walk(v, `${pathStr}.properties.${k}`);
    }
    if (node.items && typeof node.items === "object") {
      walk(node.items, `${pathStr}.items`);
    }
  }
  for (const tool of PI_OPENAI_TOOLS) {
    walk(tool.function?.parameters, tool.function?.name || "tool");
  }
  assert.deepEqual(violations, [], `Strict Gemini forbids empty OBJECT properties: ${violations.join(", ")}`);

  const stageProps = PI_OPENAI_TOOLS.find((t) => t.function?.name === "stage_patch").function.parameters.properties.patches.items.properties;
  assert.equal(stageProps.entry, undefined, "wire schema omits nested entry wrapper");
  assert.equal(stageProps.script, undefined, "wire schema omits nested script wrapper");
  assert.equal(stageProps.template, undefined, "wire schema omits nested template wrapper");
  assert.equal(stageProps.initialVariableState.type, "string", "initialVariableState must be JSON string to allow arbitrary custom keys under Gemini constrained decoding");
  assert.equal(stageProps.variables.type, "string", "variables alias must be JSON string");

  const parsedTpl = normalizeUiTemplate({
    name: "好感状态栏",
    htmlTemplate: "<div>{{affection}} {{gold}}</div>",
    initialVariableState: JSON.stringify({ affection: 35, gold: 120, clues: ["旧车票", "铜钥匙"] }),
  });
  assert.deepEqual(parsedTpl.initialVariableState, { affection: 35, gold: 120, clues: ["旧车票", "铜钥匙"] });
  const badArrTpl = normalizeUiTemplate({ name: "Bad", initialVariableState: "[1,2,3]" });
  assert.deepEqual(badArrTpl.initialVariableState, {});
});

test("Wave3-Live-2: ai-driver + core preserve Gemini extra_content/thought_signature and DeepSeek reasoning_content across multi-turn SSE tool calls", async () => {
  const capturedBodies = [];
  const origFetch = globalThis.fetch;
  let step = 0;

  globalThis.fetch = async (_url, init) => {
    step++;
    const body = JSON.parse(init.body);
    capturedBodies.push(body);
    if (step === 1) {
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先读取卡片概览" } }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_gem_1",
                type: "function",
                extra_content: { google: { thought_signature: "SIG_GEMINI_ABC123" } },
                thought_signature: "SIG_DIRECT_XYZ",
                function: { name: "batch_read", arguments: '{"ops":[{"op":"ls","target":"card"}]}' },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ];
      return new Response(makeSseStream(sse), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "已读取完成。" }, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n",
    ];
    return new Response(makeSseStream(sse), { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  try {
    const cfg = { baseUrl: "https://example.test/v1", model: "gemini-4-neon" };
    const aiDriver = createOpenAiDriver({ getConfig: () => cfg });
    const kernel = createKernel({ storage: createMemoryStorageHAL(), aiDriver, aiConfig: cfg });
    kernel.vault.set("apiKey", "sk-test-dummy-key");
    const card = await kernel.cards.create({ name: "沈青芜", personality: "冷静" });

    const host = createPluginHost(kernel);
    let core = null;
    host.register("pi-live-sig", (ctx) => {
      core = createProductionIdealCore(ctx);
      core.state.cardId = card.id;
      core.state.card = card;
      return core;
    });
    await host.activate("pi-live-sig");
    core.store.sessions = [{ id: "s_sig", title: "SigTest", cardId: card.id, projectId: "default", updatedAt: Date.now(), messageCount: 1 }];
    core.store.activeSessionId = "s_sig";
    await core.store.loadTree("s_sig", card.data.name);

    for await (const _ev of core.runTurnStream("读取卡片概览")) {}

    assert.equal(capturedBodies.length, 2);
    const step2Msgs = capturedBodies[1].messages;
    const asstMsg = step2Msgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.ok(asstMsg, "Step 2 must replay assistant message with tool_calls");
    assert.equal(asstMsg.reasoning_content, "先读取卡片概览", "Step 2 must replay native reasoning_content");
    assert.deepEqual(asstMsg.tool_calls[0].extra_content, { google: { thought_signature: "SIG_GEMINI_ABC123" } }, "Step 2 must preserve extra_content.google.thought_signature");
    assert.equal(asstMsg.tool_calls[0].thought_signature, "SIG_DIRECT_XYZ", "Step 2 must preserve direct thought_signature");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Wave3-Live-3: ai-driver auto-strips reasoning_content on HTTP 400 fallback for strict OpenAI endpoints", async () => {
  const seenPayloads = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenPayloads.push(body);
    const hasReason = body.messages.some((m) => Object.prototype.hasOwnProperty.call(m, "reasoning_content"));
    if (hasReason) {
      return new Response(JSON.stringify({ error: { message: "Unknown field: reasoning_content" } }), { status: 400 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const cfg = { baseUrl: "https://strict-openai.test/v1", model: "gpt-strict" };
    const driver = createOpenAiDriver({ getConfig: () => cfg });
    const res = await driver(
      {
        stream: false,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: null, reasoning_content: "internal", tool_calls: [{ id: "c1", type: "function", function: { name: "batch_read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c1", content: "{}" },
        ],
      },
      { getSecret: () => "sk-dummy" }
    );
    assert.equal(res.output, "ok");
    assert.equal(seenPayloads.length, 2);
    assert.equal(seenPayloads[1].messages.some((m) => Object.prototype.hasOwnProperty.call(m, "reasoning_content")), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Wave3-Live-4: buildPagesBundle appends ?v=<hostedVersion> cache-busting & hot-upgrading an ALREADY-ACTIVE workspace keeps it active and visible", async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "cw-live-pages-"));
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  try {
    const res = buildPagesBundle({ outDir: tmpOut });
    const vParam = `?v=${encodeURIComponent(res.hostedVersion)}`;
    const indexHtml = fs.readFileSync(path.join(tmpOut, "index.html"), "utf8");
    const reg = JSON.parse(fs.readFileSync(path.join(tmpOut, "CW-plugin/registry.json"), "utf8"));
    const swJs = fs.readFileSync(path.join(tmpOut, "sw.js"), "utf8");
    assert.ok(indexHtml.includes(`"defaultPluginUrl":"./CW-plugin/pi-harness-plugin.js${vParam}"`), "defaultPluginUrl must include ?v=hostedVersion");
    assert.ok(reg.plugins.every((p) => p.url.endsWith(vParam)), "all hosted registry plugin URLs must include ?v=hostedVersion");
    assert.ok(swJs.includes("ignoreSearch: true"), "sw.js offline fallback must match precached plugin URLs ignoring ?v= search query");

    // Simulate minimal DOM for workspace container + .main-wrap visibility check during hot-upgrade
    const mainWrap = { style: { display: "" } };
    const appended = [];
    const makeEl = (tag) => ({
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      style: { cssText: "", display: "" },
      classList: { add() {}, remove() {} },
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      remove() { const i = appended.indexOf(this); if (i >= 0) appended.splice(i, 1); },
      appendChild(c) { appended.push(c); return c; },
    });
    const appRoot = makeEl("div");
    globalThis.document = {
      body: appRoot,
      createElement: makeEl,
      getElementById: (id) => (id === "app" ? appRoot : null),
      querySelector: (sel) => (sel === ".main-wrap" ? mainWrap : null),
    };

    const storage = createMemoryStorageHAL();
    const mkPlugin = (ver) => `
      window.CWPluginHost.register("pi-harness", (ctx) => {
        ctx.ui.mountWorkspace({ id: "pi-workspace", label: "Pi ${ver}" });
        return { ver: "${ver}" };
      });
    `;

    // Boot 1: initial hosted install + active pi-workspace
    const b1 = await bootWorkshop({ storage });
    globalThis.window = { CWPluginHost: b1.plugins };
    await bootstrapHostedWorkspace({
      kernel: b1.kernel,
      plugins: b1.plugins,
      hostedConfig: {
        registryUrl: "./CW-plugin/registry.json?v=v1",
        defaultPluginId: "pi-harness",
        defaultPluginUrl: "./CW-plugin/pi-harness-plugin.js?v=v1",
        defaultWorkspaceId: "pi-workspace",
        version: "v1",
      },
      fetcher: async () => ({ ok: true, text: async () => mkPlugin("v1") }),
    });
    assert.equal(b1.plugins.getActiveWorkspaceId(), "pi-workspace");
    assert.equal(mainWrap.style.display, "none");

    // Boot 2: restorePersistedPlugins activates old pi-harness, switchWorkspace makes it active, then hot-upgrade to v2!
    const b2 = await bootWorkshop({ storage });
    globalThis.window = { CWPluginHost: b2.plugins };
    await restorePersistedPlugins({ plugins: b2.plugins });
    b2.plugins.switchWorkspace("pi-workspace");
    assert.equal(b2.plugins.getActiveWorkspaceId(), "pi-workspace");

    let fetchedUrl = "";
    await bootstrapHostedWorkspace({
      kernel: b2.kernel,
      plugins: b2.plugins,
      hostedConfig: {
        registryUrl: "./CW-plugin/registry.json?v=v2",
        defaultPluginId: "pi-harness",
        defaultPluginUrl: "./CW-plugin/pi-harness-plugin.js?v=v2",
        defaultWorkspaceId: "pi-workspace",
        version: "v2",
      },
      fetcher: async (url) => { fetchedUrl = url; return { ok: true, text: async () => mkPlugin("v2") }; },
    });

    assert.equal(fetchedUrl, "./CW-plugin/pi-harness-plugin.js?v=v2");
    assert.equal(b2.plugins.getActiveWorkspaceId(), "pi-workspace", "hot-upgraded active workspace must remain active");
    assert.equal(mainWrap.style.display, "none", ".main-wrap must remain hidden while pi-workspace is active");
    const wsEl = appended.find((el) => el.dataset?.pluginWorkspace === "pi-workspace");
    assert.ok(wsEl, "upgraded workspace container must be mounted");
    assert.equal(wsEl.style.display, "flex", "upgraded workspace container must remain visible (display:flex)");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
