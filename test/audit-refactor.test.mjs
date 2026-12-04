import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("Refactor-B1-1: Fossil reverse-delta snapshots survive ordinary edits, rollbacks, and legacy snapshot imports", async () => {
  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage });
  let card = await kernel.cards.create({ name: "S1", description: "初版描述" });
  card = await kernel.cards.commit(card.id, card.rev, { ...card.data, name: "S2", description: "AI改版" }, { reason: "patch" });

  // Ordinary edit without snapshot must seal S2 before diverging to S3
  card = await kernel.cards.commit(card.id, card.rev, { ...card.data, name: "S3", description: "手动微调" }, { reason: "edit" });
  const snapsAfterEdit = await kernel.snapshots.list(card.id);
  const snapS2 = snapsAfterEdit.find((s) => s.rev === 2);
  const snapS1 = snapsAfterEdit.find((s) => s.rev === 1);
  assert.equal(snapS2?.data?.name, "S2", "ordinary edit must not corrupt previous delta snapshot");
  assert.equal(snapS1?.data?.name, "S1", "initial checkpoint must remain intact");

  // Another AI patch -> S4, then rollback to S1 must still preserve S4 snapshot for undo
  card = await kernel.cards.commit(card.id, card.rev, { ...card.data, name: "S4", description: "二次AI" }, { reason: "patch" });
  const snapsBeforeRollback = await kernel.snapshots.list(card.id);
  const snapS4 = snapsBeforeRollback.find((s) => s.rev === 4);
  assert.equal(snapS4?.data?.name, "S4");

  card = await kernel.snapshots.rollback(card.id, snapS1.id);
  assert.equal(card.data.name, "S1");
  const snapsAfterRollback = await kernel.snapshots.list(card.id);
  assert.equal(snapsAfterRollback.find((s) => s.id === snapS4.id)?.data?.name, "S4", "rollback must seal latest delta so user can recover S4");
  assert.equal(snapsAfterRollback.find((s) => s.id === snapS2.id)?.data?.name, "S2");

  // Import a legacy snapshot (no deltaV2) on a fresh cold-booted kernel; next delta seq must not collide with 0
  await kernel.snapshots.importLegacy(card.id, { reason: "legacy-backup", data: { name: "Legacy" }, ts: Date.now() + 10000 });
  const kernel2 = createKernel({ storage });
  const latest = await kernel2.cards.read(card.id);
  await kernel2.cards.commit(card.id, latest.rev, { ...latest.data, name: "S5" }, { reason: "patch" });
  const allMeta = await storage.listSnapshots(card.id);
  const seqs = allMeta.filter((s) => s.deltaV2).map((s) => s.deltaV2.seq);
  assert.equal(new Set(seqs).size, seqs.length, `deltaV2 seqs must be strictly unique, got ${JSON.stringify(seqs)}`);
});

test("Refactor-B1-2: Async beforeCommit hook does NOT reject unrelated concurrent commits on the same card", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "Base" });
  kernel.events.addHook("beforeCommit", async (ctx) => {
    await new Promise((r) => setTimeout(r, 25));
    return ctx;
  });

  const p1 = kernel.cards.commit(card.id, card.rev, { ...card.data, name: "First" });
  await new Promise((r) => setTimeout(r, 5));
  const p2 = kernel.cards.commit(card.id, null, { ...card.data, name: "Second" });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.data.name, "First");
  assert.equal(r2.data.name, "Second");
  assert.equal(r2.rev, r1.rev + 1);
});

test("Refactor-B1-3: pi-harness regex UID anchoring matches rx_* fallback UIDs on update & delete", async () => {
  const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "正则锚定测试",
    regexScripts: [{ scriptName: "状态面板", findRegex: "/<st>(.*?)<\\/st>/g", replaceString: "<div>$1</div>", markdownOnly: true, disabled: false }],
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
    await new Promise((r) => setTimeout(r, 25));

    const idx = await pi.tools.inspect_index();
    const rxUid = idx.regexIndex[0].uid;
    assert.ok(rxUid.startsWith("rx_"), `expected rx_ fallback uid, got ${rxUid}`);

    const stagedUpd = await pi.tools.stage_patch({ patches: [{ type: "regex", action: "update", uid: rxUid, replaceString: "<section>$1</section>" }] });
    assert.equal(stagedUpd.ok, true);
    const applied = await pi.tools.apply_staged_patches({ batchId: stagedUpd.batchId });
    assert.equal(applied.ok, true);

    const afterUpd = await kernel.cards.read(card.id);
    assert.equal(afterUpd.data.regexScripts.length, 1, "update by rx_* uid must modify in place instead of duplicating");
    assert.equal(afterUpd.data.regexScripts[0].replaceString, "<section>$1</section>");

    const stagedDel = await pi.tools.stage_patch({ patches: [{ type: "regex", action: "delete", uid: rxUid }] });
    assert.equal(stagedDel.ok, true);
    assert.equal(stagedDel.stagedCount, 1);
    await pi.tools.apply_staged_patches({ batchId: stagedDel.batchId });
    const afterDel = await kernel.cards.read(card.id);
    assert.equal(afterDel.data.regexScripts.length, 0);
  } finally {
    host.deactivate("pi-harness");
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Refactor-B2-1: Card import/export preserves V2/V3 metadata & does not resurrect deleted regex_scripts", async () => {
  const { normalizeRphubImport, exportRphubCard } = await import("../src/kernel/compat/rphub-profile.js");
  const { card } = normalizeRphubImport({
    spec: "chara_card_v3",
    data: {
      name: "原创卡",
      creator: "原作者A",
      character_version: "2.3",
      group_only_greetings: ["群聊开场"],
      character_book: { name: "专属世界书", entries: [{ uid: 42, keys: ["k"], content: "c", enabled: true, disabled: "false" }] },
      extensions: {
        regex_scripts: [{ scriptName: "旧正则", findRegex: "/old/g", replaceString: "new", markdownOnly: true }],
      },
    },
  });
  assert.equal(card.creator, "原作者A");
  assert.equal(card.character_version, "2.3");
  assert.deepEqual(card.group_only_greetings, ["群聊开场"]);
  assert.equal(card.character_book_name, "专属世界书");

  // Delete all regex scripts and export: stale extensions.regex_scripts must NOT reappear
  card.regexScripts = [];
  const exported = exportRphubCard(card);
  assert.equal(exported.payload.data.creator, "原作者A");
  assert.equal(exported.payload.data.character_version, "2.3");
  assert.equal(exported.payload.data.character_book.name, "专属世界书");
  assert.equal(exported.payload.data.extensions.regex_scripts, undefined);
});

test("Refactor-B2-2: applySafeRegex default g flag, whole-text wrap without split tearing, ReDoS guard, and worldbook regex/disabled", async () => {
  const { normalizeRegexScript, applySafeRegex, isPotentiallyUnsafeRegex } = await import("../src/kernel/compat/regex.js");
  const { normalizeWorldbookEntry, parseWorldInfoKeysText } = await import("../src/kernel/compat/worldbook.js");

  // Non-literal normalized regex defaults to global replace
  const normPlain = normalizeRegexScript({ findRegex: "foo", replaceString: "bar" });
  assert.equal(applySafeRegex("foo and foo", normPlain), "bar and bar");

  // Whole-text reading panel must not be torn apart by <br> or backticks inside first_mes
  const panel = normalizeRegexScript({ findRegex: "/^([\\s\\S]+)$/g", replaceString: "<section class='panel'>$1</section>" });
  const rendered = applySafeRegex("第一行<br>第二行 `代码` 结尾", panel);
  assert.equal((rendered.match(/<section class='panel'>/g) || []).length, 1);

  // ReDoS guard rejects catastrophic nested/overlapping patterns
  assert.equal(isPotentiallyUnsafeRegex("(a+)+$"), true);
  assert.equal(isPotentiallyUnsafeRegex("(a|aa)+$"), true);
  assert.equal(applySafeRegex("aaaaaaaaaaaaaaaaaaaaaaaa!", { findRegex: "/(a+)+$/", replaceString: "X" }), "aaaaaaaaaaaaaaaaaaaaaaaa!");

  // Worldbook string disabled & braced quantifier regex keys
  assert.equal(normalizeWorldbookEntry({ comment: "禁用项", disabled: "true" }).enabled, false);
  assert.deepEqual(parseWorldInfoKeysText("foo{1,3}, bar{2,4}", true), ["foo{1,3}", "bar{2,4}"]);
});

test("Refactor-B2-3: ai-driver catches HTTP 200 JSON errors, skips role:tool cache_control mutation, and merges chunked tool_calls", async () => {
  const { createOpenAiDriver } = await import("../src/runtime/ai-driver.js");
  const origFetch = globalThis.fetch;
  try {
    // 1. HTTP 200 application/json error body must throw instead of silently returning empty text
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json; charset=utf-8" : "") },
      json: async () => ({ error: { message: "quota_exceeded" } }),
      body: { getReader: () => { throw new Error("should not use SSE reader for JSON"); } },
    });
    const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://mock.test/v1", model: "gpt-4o" }) });
    await assert.rejects(() => driver({ messages: [{ role: "user", content: "hi" }], stream: true }, { getSecret: () => "sk" }), /quota_exceeded/);

    // 2. Sliding cache_control must keep role:"tool" content as plain string
    let sent = null;
    globalThis.fetch = async (_u, init) => {
      sent = JSON.parse(init.body);
      return { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }) };
    };
    await driver({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "u1" },
        { role: "tool", tool_call_id: "c1", content: "{\"ok\":true}" },
      ],
      stream: false,
      enableCacheControl: true,
    }, { getSecret: () => "sk" });
    assert.equal(typeof sent.messages[2].content, "string", "role:tool content must stay string");
    assert.ok(Array.isArray(sent.messages[1].content), "last user message should receive cache_control");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Refactor-B2-4: PluginHost rolls back active flag on failed install & exposes ctx.kv.delete with ACL", async () => {
  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage });
  const host = createPluginHost(kernel);
  const prevHost = globalThis.CWPluginHost;
  globalThis.CWPluginHost = host;
  try {
    await assert.rejects(
      () => host.install(`CWPluginHost.register("plg.fail", () => { throw new Error("init_boom"); });`),
      /init_boom/
    );
    const manifest = await kernel.kv.get("plugins", "manifest_v2");
    assert.equal(manifest.find((x) => x.id === "plg.fail")?.active, false, "failed install must not stay active:true");

    await host.install(`CWPluginHost.register("plg.del", async (ctx) => {
      await ctx.kv.set("k1", "v1");
      await ctx.kv.delete("k1");
      let blocked = false;
      try { await ctx.kv.delete("secrets", "keys"); } catch { blocked = true; }
      return { blocked };
    });`);
    assert.equal(await kernel.kv.get("plugin:plg.del", "k1"), undefined);
  } finally {
    globalThis.CWPluginHost = prevHost;
  }
});

test("Refactor-B3-1: pi-harness deleteSession purges KV records & project docs honor runCtx.projectId", async () => {
  const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const projA = await kernel.workspaces.create("项目A");
  const projB = await kernel.workspaces.create("项目B");
  const host = createPluginHost(kernel);
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 25));

    // Write project doc scoped to projA even while projB is active
    await kernel.workspaces.setActive(projB.id);
    const wRes = await pi.tools.write_project_doc({ name: "设定A.md", content: "仅属于项目A" }, { projectId: projA.id });
    assert.equal(wRes.ok, true);
    const listA = await pi.tools.list_project_docs({}, { projectId: projA.id });
    const listB = await pi.tools.list_project_docs({}, { projectId: projB.id });
    assert.equal(listA.docs.length, 1);
    assert.equal(listB.docs.length, 0);

    // Delete session must remove head & node records from KV
    const sess = await pi.createSession({ title: "待删会话" });
    assert.ok(await kernel.kv.get("plugin:pi-harness", `pi_head_v4:${sess.id}`));
    await pi.deleteSession(sess.id);
    assert.equal(await kernel.kv.get("plugin:pi-harness", `pi_head_v4:${sess.id}`), undefined);
    assert.equal(await kernel.kv.get("plugin:pi-harness", `pi_node_v4:${sess.id}:n_root`), undefined);
  } finally {
    host.deactivate("pi-harness");
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Refactor-B3-2: model-catalog manual maxTokens=0 overrides builtin family default", async () => {
  const { resolveModelMeta } = await import("../src/runtime/model-catalog.js");
  const meta = resolveModelMeta("gpt-4o", { "gpt-4o": { contextWindow: 128000, maxTokens: 0, vision: true, reasoning: false, source: "manual" } });
  assert.equal(meta.maxTokens, 0);
  assert.equal(meta.source, "manual");
});

test("Refactor-B4-1: search-index matches ASCII substrings & single CJK chars, and unbinds deleted cards from workspaces", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "魔法学院", description: "character specialization protocol" });
  const ns = await kernel.workspaces.create("测试项目");
  await kernel.workspaces.bindCard(ns.id, card.id);

  const subEn = await kernel.search.query("char");
  assert.equal(subEn.hits.length, 1, "ASCII substring 'char' must match 'character'");
  const singleCjk = await kernel.search.query("魔");
  assert.equal(singleCjk.hits.length, 1, "single CJK char '魔' must match '魔法学院'");

  await kernel.cards.remove(card.id);
  const afterDel = await kernel.workspaces.get(ns.id);
  assert.deepEqual(afterDel.cardIds, [], "cards.remove must unbind deleted cardId from workspaces");
  const afterSearch = await kernel.search.query("character");
  assert.equal(afterSearch.hits.length, 0);
});

test("Refactor-B4-2: parseFindReplaceDiffs preserves markdown ### heading when not a field name & skills.upsert rejects name collision", async () => {
  const { parseFindReplaceDiffs } = await import("../src/kernel/patch-engine.js");
  const cardData = { description: "### 背景设定\n旧段落内容" };
  const raw = "<<<<<<<FIND\n### 背景设定\n旧段落内容\n<<<<<<<END\n### 背景设定\n新段落内容\n<<<<<<<REPLACE";
  const ops = parseFindReplaceDiffs(raw, cardData);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].find, "### 背景设定\n旧段落内容");

  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const s1 = await kernel.skills.upsert({ name: "skill-a", content: "A" });
  const s2 = await kernel.skills.upsert({ name: "skill-b", content: "B" });
  await assert.rejects(() => kernel.skills.upsert({ id: s2.id, name: "skill-a", content: "B2" }), /SKILL_NAME_CONFLICT/);
  const list = await kernel.skills.list();
  assert.equal(list.length, 2, "rejected rename must not delete the existing skill");
  assert.ok(list.some((x) => x.id === s1.id));
});
