import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { compileCardForSillyTavern, buildRphubProtectedPng, mapWorldbookPositionForSillyTavern } from "../src/kernel/compat/st-compiler.js";
import { findTextChunks } from "../src/storage/png-chunks.js";
import { extractCharaDataFromPng } from "../src/storage/png-chara.js";
import { buildPagesBundle } from "../scripts/build-pages.mjs";
import {
  exportFullWorkspaceBundle,
  importFullWorkspaceBundle,
  pushToGithubGist,
  pullFromGithubGist,
  pushToWebdav,
  pullFromWebdav,
  encodeBasicAuth,
} from "../src/features/cloud-sync.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

// Valid 1x1 transparent PNG bytes
const TINY_PNG = new Uint8Array(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
));

function createMockBrowserEnv(host, width = 390) {
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const docListeners = new Map();
  const makeNode = (tag = "div") => {
    const classes = new Set();
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id: "",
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
        toggle: (x, f) => { const on = f !== undefined ? !!f : !classes.has(x); on ? classes.add(x) : classes.delete(x); return on; },
        contains: (x) => classes.has(x),
      },
      setAttribute: (k, v) => { attrs.set(k, String(v)); if (k === "id") node.id = String(v); },
      getAttribute: (k) => attrs.get(k) ?? null,
      appendChild(c) { node.children.push(c); return c; },
      insertBefore(c) { node.children.push(c); return c; },
      insertAdjacentHTML: () => {},
      remove: () => {},
      focus: () => {},
      contains: () => true,
      closest: (sel) => (node._matchSel === sel ? node : null),
      querySelector: () => makeNode("div"),
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    return node;
  };
  const addDocListener = (ev, fn) => {
    if (!docListeners.has(ev)) docListeners.set(ev, []);
    docListeners.get(ev).push(fn);
  };
  const rmDocListener = (ev, fn) => {
    if (docListeners.has(ev)) docListeners.set(ev, docListeners.get(ev).filter((x) => x !== fn));
  };
  const appEl = makeNode("div"); appEl.id = "app";
  const modeBtn = makeNode("button"); modeBtn.id = "mode-toggle"; appEl.appendChild(modeBtn);
  globalThis.window = { CWPluginHost: host, innerWidth: width, addEventListener: addDocListener, removeEventListener: rmDocListener };
  globalThis.document = {
    head: makeNode("head"),
    body: makeNode("body"),
    activeElement: null,
    createElement: makeNode,
    getElementById: (id) => (id === "app" ? appEl : id === "mode-toggle" ? modeBtn : makeNode("div")),
    querySelector: () => makeNode("div"),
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
  return {
    fireClick,
    cleanup() {
      if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
      if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    },
  };
}

test("Wave3-1: Starter cards, sample-first pacing (byte-identical system prompt!), KV-cache savings stats, and 3-turn auto-playtest clinic", async () => {
  const capturedSystemPrompts = [];
  const capturedUserMsgs = [];
  let agentCalls = 0;
  let playCalls = 0;

  const mockAiDriver = async (req) => {
    if (Array.isArray(req.tools) && req.tools.length) {
      agentCalls++;
      capturedSystemPrompts.push(req.messages[0]?.content || "");
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      capturedUserMsgs.push(String(lastUser?.content || ""));
      if (agentCalls === 1) {
        return {
          output: "",
          usage: { input: 4000, output: 120, cacheRead: 3200, total: 4120 },
          toolCalls: [{
            id: "tc_wb_sample",
            name: "stage_patch",
            args: {
              patches: [{
                type: "worldbook",
                action: "add",
                comment: "打样词条·老旧铁盒",
                keys: ["铁盒"],
                content: "抽屉里藏着一只生锈的铁盒。",
              }],
            },
          }],
        };
      }
      return {
        output: "已按先打样模式试写 1 条世界书样稿，请确认文风。",
        usage: { input: 5000, output: 80, cacheRead: 4200, total: 5080 },
      };
    }

    // Playtest or simulated player
    const sys = String(req.messages[0]?.content || "");
    if (sys.includes("真实文字角色扮演玩家")) {
      return { output: "我低头看了看柜台上的铁皮箱，试探着问她里面装的是什么。" };
    }
    playCalls++;
    return {
      think: "测试思考链",
      output: playCalls === 1
        ? "【1995年11月03日 18时】\n\n她琥珀色的眼睛死死盯着柜台下的铁皮箱，嘴角勾起一抹冷笑。"
        : "【1995年11月03日 19时】\n\n空气仿佛凝固了一瞬，她没有接话，只是把账本合上。",
    };
  };

  const kernel = createKernel({ storage: createMemoryStorageHAL(), aiDriver: mockAiDriver });
  const card = await kernel.cards.create({
    name: "孟春苗",
    personality: "老杂货铺掌柜",
    first_mes: "『进来坐吧。』",
    worldInfo: [
      { uid: "wb_hit", comment: "铁皮箱线索", keys: ["铁皮箱"], content: "箱子里是旧账本。", constant: false, enabled: true, position: "at_depth", depth: 2 },
      { uid: "wb_miss", comment: "未触发暗线·失踪船票", keys: ["船票", "码头"], content: "藏在灶台下的船票。", constant: false, enabled: true, position: "at_depth", depth: 2 },
    ],
  });

  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {}, openModal: () => {}, closeModal: () => {} });
  const env = createMockBrowserEnv(host, 390);
  try {
    new Function(fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8"))();
    const pi = await host.activate("pi-harness");
    host.switchWorkspace("pi-workspace");
    await new Promise((r) => setTimeout(r, 40));

    // Verify buildSystemPrompt() is 100% byte-identical between direct and sample pacing modes
    const sysDirect = pi.buildSystemPrompt();
    assert.equal(pi.engine.state.pacingMode, "direct");

    // Click starter #1 ("new_card") -> switches pacingMode to "sample" & prefills template
    await env.fireClick("[data-pi-starter]", (b) => { b.setAttribute("data-pi-starter", "new_card"); });
    assert.equal(pi.engine.state.pacingMode, "sample");
    assert.ok(pi.engine.state.inputDraft.includes("核心反差"));

    const sysSample = pi.buildSystemPrompt();
    assert.equal(sysSample, sysDirect, "pacingMode must NEVER mutate buildSystemPrompt() (KV-cache invariance!)");

    // Click starter #2 ("audit_refresh") -> pins card-audit-clinic
    await env.fireClick("[data-pi-starter]", (b) => { b.setAttribute("data-pi-starter", "audit_refresh"); });
    assert.ok(pi.engine.state.pinnedSkills.includes("card-audit-clinic"));

    // Run a turn in sample pacing mode -> userNode.llmContent gets sample hint, doneNode gets sampleReview: true
    await pi.runTurn("先帮我打样写一条世界书");
    assert.ok(capturedUserMsgs[0].includes("[创作节奏: 先打样模式"), "sample pacing hint must be injected via userNode.llmContent");
    const activePath = pi.store.getActivePath();
    const lastAsst = [...activePath].reverse().find((n) => n.role === "assistant" && !n.isIntermediate);
    assert.equal(lastAsst?.sampleReview, true, "doneNode after worldbook stage_patch in sample mode must mark sampleReview");

    // KV-Cache savings stats
    const stats = pi.engine.computeBranchCacheStats(pi.store.activeSessionId);
    assert.equal(stats.cacheRead, 7400);
    assert.ok(stats.hitPct >= 80, `expected high cache hitPct, got ${stats.hitPct}`);

    // Click toggle-pacing & tweak-sample-style cleanly (zero crash)
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "toggle-pacing"; });
    assert.equal(pi.engine.state.pacingMode, "direct");
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "tweak-sample-style"; });
    assert.ok(pi.engine.state.inputDraft.includes("文风细节"));

    // Run 3-turn Auto-Playtest Clinic
    const clinicRes = await pi.playtest.runAutoPlaytestClinic({ turns: 3 });
    assert.equal(clinicRes.ok, true);
    const report = pi.playtest.state.lastClinicReport;
    assert.ok(report, "lastClinicReport must be populated");
    assert.equal(report.turnsCompleted, 3);
    assert.equal(report.totalDynamicEntryCount, 3); // 2 original + 1 auto-applied sample entry
    assert.equal(report.triggeredEntryCount, 1); // wb_hit fired on "铁皮箱"
    assert.ok(report.untriggeredEntries.includes("未触发暗线·失踪船票"), "must report untriggered dynamic worldbook entries");
    assert.ok(report.slopHits.count >= 3, `must detect cliché slop hits, got ${report.slopHits.count}`);
    assert.ok(report.slopHits.examples.includes("琥珀色"));

    // Click play-clinic-to-agent -> prefills draft cleanly
    await env.fireClick("[data-pi-act]", (b) => { b.dataset.piAct = "play-clinic-to-agent"; });
    assert.ok(pi.engine.state.inputDraft.includes("自动试玩体检报告"));

    host.deactivate("pi-harness");
  } finally {
    env.cleanup();
  }
});

test("Wave3-2: SillyTavern V3 compiler (7-position mapping, alternate_greetings, uiTemplates -> WB+Regex) & RP-Hub 1.6 soft-lock PNG roundtrip", () => {
  // Verify all 7 position mappings
  assert.deepEqual(mapWorldbookPositionForSillyTavern("system_top"), { position: 0, depth: 0, role: 0 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("before_char"), { position: 0, depth: 0, role: 0 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("after_char"), { position: 1, depth: 0, role: 0 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("global_note"), { position: 4, depth: 2, role: 0 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("at_depth", 3), { position: 4, depth: 3, role: 1 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("at_depth"), { position: 4, depth: 4, role: 1 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("user_top"), { position: 4, depth: 1, role: 1 });
  assert.deepEqual(mapWorldbookPositionForSillyTavern("assistant_top"), { position: 4, depth: 0, role: 2 });

  const sampleCard = {
    name: "双端测试角色",
    description: "广场展示简介",
    personality: "冷静寡言的调查员",
    scenario: "雨夜旧档案室",
    first_mes: "主开场白",
    alternate_greetings: ["分支开场白 A", "分支开场白 B"],
    tags: ["悬疑", "复古"],
    creator: "测试作者",
    worldInfo: [
      { uid: "w1", comment: "顶层", keys: ["a"], content: "sys", position: "system_top", order: 1, enabled: true },
      { uid: "w2", comment: "角色后", keys: ["b"], content: "after", position: "after_char", order: 2, enabled: true },
      { uid: "w3", comment: "全局注记", keys: ["c"], content: "gn", position: "global_note", order: 3, enabled: true },
      { uid: "w4", comment: "深度3", keys: ["d"], content: "dep", position: "at_depth", depth: 3, order: 4, enabled: true },
      { uid: "w5", comment: "用户顶", keys: ["e"], content: "ut", position: "user_top", order: 5, enabled: true },
      { uid: "w6", comment: "助手顶", keys: ["f"], content: "at", position: "assistant_top", order: 6, enabled: true },
    ],
    uiTemplates: [
      {
        id: "tpl_bar",
        name: "调查状态栏",
        enabled: true,
        htmlTemplate: "<div>线索：{{clues}} | {{#each items}}<span>{{this}}</span>{{/each}}</div>",
        cssTemplate: ".cw-st-ui-card{padding:8px;}",
        jsTemplate: "window.__cwUiReady = true;",
        initialVariableState: { clues: 2, items: ["铜钥匙"] },
      },
    ],
  };

  const compiled = compileCardForSillyTavern(sampleCard);
  assert.equal(compiled.spec, "chara_card_v3");
  assert.deepEqual(compiled.data.alternate_greetings, ["分支开场白 A", "分支开场白 B"]);
  assert.equal(compiled.data.scenario, "雨夜旧档案室");

  const entries = compiled.data.character_book.entries;
  assert.equal(entries.length, 7); // 6 original + 1 compiled UI protocol
  assert.equal(entries[0].position, 0);
  assert.equal(entries[0].role, 0);
  assert.equal(entries[2].position, 4);
  assert.equal(entries[2].depth, 2);
  assert.equal(entries[3].position, 4);
  assert.equal(entries[3].depth, 3);
  assert.equal(entries[3].role, 1);
  assert.equal(entries[4].depth, 1);
  assert.equal(entries[4].role, 1);
  assert.equal(entries[5].depth, 0);
  assert.equal(entries[5].role, 2);

  const uiWb = entries.find((e) => e.comment === "[CW编译] 状态栏变量更新协议");
  assert.ok(uiWb && uiWb.constant === true && uiWb.position === 1 && uiWb.order === 990);
  assert.ok(uiWb.content.includes("<ui_template_updates>") && uiWb.content.includes("clues"));

  const uiRx = compiled.data.extensions.regex_scripts.find((r) => r.scriptName === "[CW编译] RP-Hub动态状态栏渲染");
  assert.ok(uiRx, "must compile uiTemplates into SillyTavern display regex script");
  assert.equal(uiRx.markdownOnly, true);
  assert.equal(uiRx.promptOnly, false);
  assert.equal(uiRx.runOnEdit, true);
  assert.deepEqual(uiRx.placement, [2]);
  assert.ok(uiRx.replaceString.includes('<template class="cw-st-delta">$1</template>'), "must use <template> instead of <script type=application/json> to avoid </script> breakout");
  assert.ok(uiRx.replaceString.includes("cw-st-ui-mount") && uiRx.replaceString.includes("window.__cwUiReady = true;"), "must embed jsTemplate and re-hydrate scripts");
  assert.ok(uiRx.replaceString.includes("createElement('script')"), "must re-instantiate script tags after innerHTML");

  // Idempotency: re-compiling an already-compiled card must NOT duplicate [CW编译] entries
  const recompiledInput = structuredClone(compiled);
  recompiledInput.data.uiTemplates = sampleCard.uiTemplates;
  const compiledTwice = compileCardForSillyTavern(recompiledInput);
  assert.equal(
    compiledTwice.data.character_book.entries.filter((e) => e.comment === "[CW编译] 状态栏变量更新协议").length,
    1,
    "re-compiling must remain idempotent with exactly 1 [CW编译] worldbook entry"
  );
  assert.equal(
    compiledTwice.data.extensions.regex_scripts.filter((r) => r.scriptName === "[CW编译] RP-Hub动态状态栏渲染").length,
    1,
    "re-compiling must remain idempotent with exactly 1 [CW编译] regex script"
  );

  // RP-Hub 1.6 Soft-Lock PNG roundtrip
  const lockedPng = buildRphubProtectedPng(TINY_PNG, sampleCard, { author: "签名字段测试" });
  const chunks = findTextChunks(lockedPng, ["chara", "ccv3", "RoleplayHubCard", "rp_hub_credit"], { caseInsensitive: true });
  assert.equal(chunks.chara, undefined, "chara chunk must be stripped in 1.6 soft-lock PNG");
  assert.equal(chunks.ccv3, undefined, "ccv3 chunk must be stripped in 1.6 soft-lock PNG");
  assert.ok(chunks.RoleplayHubCard, "RoleplayHubCard iTXt chunk must be present");
  assert.equal(chunks.rp_hub_credit, "签名字段测试");
  const roundtrip = extractCharaDataFromPng(lockedPng);
  assert.equal(roundtrip?.data?.name, "双端测试角色");
});

test("Wave3-3: buildPagesBundle generates valid PWA manifest, icon.svg, sw.js (ignoring external APIs), and leaves offline singlefile clean", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pages-pwa-"));
  try {
    const res = buildPagesBundle({ root, outDir: tmpOut });
    assert.ok(res.indexBytes > 10000);

    const manifestPath = path.join(tmpOut, "manifest.webmanifest");
    const iconPath = path.join(tmpOut, "icon.svg");
    const swPath = path.join(tmpOut, "sw.js");
    const indexPath = path.join(tmpOut, "index.html");
    const offlineSingleFile = path.join(root, "dist", "角色卡工坊 Canary 0.1.5.1.html");

    assert.ok(fs.existsSync(manifestPath), "manifest.webmanifest must exist");
    assert.ok(fs.existsSync(iconPath), "icon.svg must exist");
    assert.ok(fs.existsSync(swPath), "sw.js must exist");

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.name, "角色卡工坊");
    assert.ok(Array.isArray(manifest.icons) && manifest.icons[0].src === "./icon.svg");

    const swCode = fs.readFileSync(swPath, "utf8");
    assert.doesNotThrow(() => new Function(swCode), "sw.js must be valid JS");
    assert.ok(swCode.includes('req.method !== "GET"'), "sw.js must ignore non-GET requests");
    assert.ok(swCode.includes("url.origin !== self.location.origin"), "sw.js must ignore external origins (LLM/WebDAV/Gist APIs)");

    const indexHtml = fs.readFileSync(indexPath, "utf8");
    assert.ok(indexHtml.includes('<link rel="manifest" href="./manifest.webmanifest" />'));
    assert.ok(indexHtml.includes('serviceWorker.register("./sw.js")'));

    const offlineHtml = fs.readFileSync(offlineSingleFile, "utf8");
    assert.ok(!offlineHtml.includes("manifest.webmanifest"), "offline file:// singlefile HTML must NOT contain broken manifest link");

    // Verify modifying dist/*.html rotates hostedVersion & sw.js CACHE_NAME
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pages-root-"));
    const tmpOut2 = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pages-pwa2-"));
    try {
      fs.mkdirSync(path.join(tmpRoot, "dist"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "CW-plugin"), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, "dist", "角色卡工坊 Canary 0.1.5.1.html"), offlineHtml + "\n<!-- cache-bust-test -->", "utf8");
      for (const ent of fs.readdirSync(path.join(root, "CW-plugin"), { withFileTypes: true })) {
        if (ent.isFile() && (ent.name === "registry.json" || ent.name.endsWith(".js") || ent.name.endsWith(".txt"))) {
          fs.copyFileSync(path.join(root, "CW-plugin", ent.name), path.join(tmpRoot, "CW-plugin", ent.name));
        }
      }
      const res2 = buildPagesBundle({ root: tmpRoot, outDir: tmpOut2 });
      const swCode2 = fs.readFileSync(path.join(tmpOut2, "sw.js"), "utf8");
      assert.notEqual(res2.hostedVersion, res.hostedVersion, "changing dist/*.html must rotate hostedVersion");
      assert.notEqual(swCode2, swCode, "changing dist/*.html must rotate sw.js CACHE_NAME");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(tmpOut2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("Wave3-4: Cloud Sync lossless workspace bundle roundtrip + mocked GitHub Gist (POST/PATCH/GET) + mocked WebDAV (PUT/GET Basic Auth)", async () => {
  // 1. Export -> Import lossless roundtrip without wiping secrets
  const k1 = createKernel({ storage: createMemoryStorageHAL() });
  k1.vault.set("apiKey", "sk-never-export-me");
  const c1 = await k1.cards.create({ name: "云同步角色", personality: "测试人设", first_mes: "开场" });
  await k1.cards.setAvatar(c1.id, c1.rev, TINY_PNG, "image/png");
  await k1.workspaces.addRef(null, { name: "小说设定集.md", kind: "text", content: "第三章：铁皮箱的来历。" });
  await k1.kv.set("presets", "frameworks", [{ id: "fw_custom", name: "自定义预设", items: [] }]);

  const bundle = await exportFullWorkspaceBundle(k1);
  assert.equal(bundle.format, "cw-cloud-sync-v1");
  assert.equal(bundle.cards.length, 1);
  assert.equal(Object.keys(bundle.avatars).length, 1);
  assert.ok(!JSON.stringify(bundle).includes("sk-never-export-me"), "cloud sync bundle must NEVER leak secrets");

  const k2 = createKernel({ storage: createMemoryStorageHAL() });
  k2.vault.set("apiKey", "sk-existing-secret-must-stay");
  const importRes = await importFullWorkspaceBundle(k2, bundle);
  assert.equal(importRes.ok, true);
  assert.equal(importRes.cardsRestored, 1);
  assert.equal(importRes.avatarsRestored, 1);
  assert.equal(importRes.refsRestored, 1);
  assert.equal(k2.vault.has("apiKey"), true, "import must NOT wipe existing vault secrets");
  const restoredMetas = await k2.cards.listMeta();
  assert.equal(restoredMetas[0].name, "云同步角色");
  const restoredCard = await k2.cards.read(restoredMetas[0].id);
  assert.ok(restoredCard.avatarHash, "avatar must be restored");
  const restoredFws = await k2.kv.get("presets", "frameworks");
  assert.equal(restoredFws?.[0]?.id, "fw_custom");

  // 2. Mocked GitHub Gist: auto-create (POST), update (PATCH), pull (GET)
  const gistCalls = [];
  let storedGistContent = "";
  const mockGistFetch = async (url, init) => {
    gistCalls.push({ url, method: init.method, auth: init.headers?.Authorization });
    if (init.method === "POST" && url === "https://api.github.com/gists") {
      const body = JSON.parse(init.body);
      storedGistContent = body.files["cw-workshop-backup.json"].content;
      return { ok: true, status: 201, async json() { return { id: "gist_auto_123", html_url: "https://gist.github.com/gist_auto_123", updated_at: "2026-01-01T00:00:00Z" }; } };
    }
    if (init.method === "PATCH" && url === "https://api.github.com/gists/gist_auto_123") {
      const body = JSON.parse(init.body);
      storedGistContent = body.files["cw-workshop-backup.json"].content;
      return { ok: true, status: 200, async json() { return { id: "gist_auto_123", updated_at: "2026-01-02T00:00:00Z" }; } };
    }
    if (init.method === "GET" && url === "https://api.github.com/gists/gist_auto_123") {
      return { ok: true, status: 200, async json() { return { id: "gist_auto_123", updated_at: "2026-01-02T00:00:00Z", files: { "cw-workshop-backup.json": { filename: "cw-workshop-backup.json", content: storedGistContent } } }; } };
    }
    return { ok: false, status: 404, async text() { return "not found"; } };
  };

  const created = await pushToGithubGist({ token: "ghp_test", bundle, fetchFn: mockGistFetch });
  assert.equal(created.created, true);
  assert.equal(created.gistId, "gist_auto_123");

  const updated = await pushToGithubGist({ token: "ghp_test", gistId: created.gistId, bundle, fetchFn: mockGistFetch });
  assert.equal(updated.created, false);
  assert.equal(updated.gistId, "gist_auto_123");

  const pulledGist = await pullFromGithubGist({ token: "ghp_test", gistId: created.gistId, fetchFn: mockGistFetch });
  assert.equal(pulledGist.ok, true);
  assert.equal(pulledGist.bundle.cards[0].name, "云同步角色");
  assert.deepEqual(gistCalls.map((c) => c.method), ["POST", "PATCH", "GET"]);

  // 3. Mocked WebDAV: PUT & GET with Basic Auth
  const davCalls = [];
  let davStored = "";
  const mockDavFetch = async (url, init) => {
    davCalls.push({ url, method: init.method, auth: init.headers?.Authorization });
    if (init.method === "PUT") {
      davStored = init.body;
      return { ok: true, status: 201 };
    }
    if (init.method === "GET") {
      return { ok: true, status: 200, async text() { return davStored; } };
    }
    return { ok: false, status: 405 };
  };

  const davPush = await pushToWebdav({
    url: "https://dav.example.com/cw/",
    username: "alice",
    password: "app-password-123",
    bundle,
    fetchFn: mockDavFetch,
  });
  assert.equal(davPush.ok, true);
  assert.equal(davPush.url, "https://dav.example.com/cw/cw-workshop-backup.json");

  const davPull = await pullFromWebdav({
    url: "https://dav.example.com/cw/",
    username: "alice",
    password: "app-password-123",
    fetchFn: mockDavFetch,
  });
  assert.equal(davPull.ok, true);
  assert.equal(davPull.bundle.cards[0].name, "云同步角色");
  const expectedAuth = `Basic ${encodeBasicAuth("alice", "app-password-123")}`;
  assert.equal(davCalls[0].auth, expectedAuth);
  assert.equal(davCalls[1].auth, expectedAuth);
});
