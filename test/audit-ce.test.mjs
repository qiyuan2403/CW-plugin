import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createScheduler } from "../src/kernel/scheduler.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { signal, effect, batch } from "../src/runtime/signal.js";
import { fixAndParse } from "../src/kernel/patch-engine.js";
import { splitThinkOutput } from "../src/runtime/ai-driver.js";
import { normalizeRphubImport } from "../src/kernel/compat/rphub-profile.js";
import { normalizeUiTemplate } from "../src/kernel/compat/ui-template.js";
import { exportRegexScript, applySafeRegex } from "../src/kernel/compat/regex.js";
import { createNaiCache } from "../src/features/nai-cache.js";
import { restorePersistedPlugins } from "../src/app.js";

test("CE-1: afterCommit hook committing on same card does NOT deadlock", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "DeadlockTest", description: "v1" });
  let ranHook = false;
  kernel.events.addHook("afterCommit", async ({ id, rev, reason }) => {
    if (reason === "first") {
      ranHook = true;
      const cur = await kernel.cards.read(id);
      await kernel.cards.commit(id, rev, { ...cur.data, description: "v3_from_hook" }, { reason: "hook_followup" });
    }
  });
  await kernel.cards.commit(card.id, 1, { ...card.data, description: "v2" }, { reason: "first" });
  const finalCard = await kernel.cards.read(card.id);
  assert.equal(ranHook, true);
  assert.equal(finalCard.rev, 3);
  assert.equal(finalCard.data.description, "v3_from_hook");
});

test("CE-2: concurrent setAvatar(id, null, bytes) does NOT overwrite concurrent text commit", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "AvatarRace", description: "v1" });
  const [cRes, aRes] = await Promise.all([
    kernel.cards.commit(card.id, 1, { ...card.data, description: "updated_text" }, { reason: "text" }),
    kernel.cards.setAvatar(card.id, null, new Uint8Array([1, 2, 3, 4]), "image/png"),
  ]);
  const finalCard = await kernel.cards.read(card.id);
  assert.equal(finalCard.data.description, "updated_text");
  assert.ok(finalCard.avatarHash.length === 64);
});

test("CE-3: listSnapshots breaks same-ms ties by rev descending", async () => {
  const hal = createMemoryStorageHAL();
  const now = Date.now();
  await hal.putSnapshot({ id: "s1", cardId: "c1", rev: 1, createdAt: now, data: { name: "A" } });
  await hal.putSnapshot({ id: "s2", cardId: "c1", rev: 2, createdAt: now, data: { name: "B" } });
  await hal.putSnapshot({ id: "s3", cardId: "c1", rev: 3, createdAt: now, data: { name: "A" } });
  const list = await hal.listSnapshots("c1");
  assert.equal(list[0].rev, 3);
  assert.equal(list[1].rev, 2);
  assert.equal(list[2].rev, 1);
});

test("CE-4: overlapping ai.invoke calls keep background paused via ref-counting", async () => {
  const sched = createScheduler();
  let bgRan = false;
  sched.setBackgroundPaused(true);
  sched.setBackgroundPaused(true);
  sched.schedule("background", () => { bgRan = true; });
  sched.setBackgroundPaused(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bgRan, false, "background must stay paused while 2nd caller holds pause");
  sched.setBackgroundPaused(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bgRan, true);
});

test("CE-5: patch.preview matches patch.apply sequentially on overlapping ops", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "Seq", description: "A B C" });
  const ops = [
    { op: "replace_text", field: "description", find: "A B", replace: "X" },
    { op: "replace_text", field: "description", find: "B C", replace: "Y" },
  ];
  const pv = await kernel.patch.preview(card.id, ops);
  assert.equal(pv.items[0].ok, true);
  assert.equal(pv.items[1].ok, false, "2nd op must fail in preview just like apply");
});

test("CE-6: fixAndParse extracts JSON array wrapped in natural language", () => {
  const raw = 'Here is the diff:\n[{"op":"replace_text","field":"description","find":"a","replace":"b"}]\nDone!';
  const parsed = fixAndParse(raw);
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].op, "replace_text");
});

test("CE-7: integrity-gate setPath blocks __proto__ prototype pollution", () => {
  delete Object.prototype.cw_polluted;
  normalizeRphubImport({ name: "Evil", extensions: JSON.parse('{"__proto__":{"cw_polluted":"PWNED"}}') });
  assert.equal(({}).cw_polluted, undefined);
});

test("CE-8: normalizeUiTemplate rejects array initialVariableState", () => {
  const tpl = normalizeUiTemplate({ name: "T", initialVariableState: [1, 2, 3] });
  assert.equal(Array.isArray(tpl.initialVariableState), false);
  assert.deepEqual(tpl.initialVariableState, {});
});

test("CE-9 & CE-10: exportRegexScript preserves empty replaceString & applySafeRegex respects flagless /a/", () => {
  const exp = exportRegexScript({ scriptName: "R", findRegex: "/a/", replaceString: "", rawReplacement: "OLD" });
  assert.equal(exp.replaceString, "");
  assert.equal(applySafeRegex("a a a", { findRegex: "/a/", replaceString: "b" }), "b a a");
});

test("CE-11 & CE-12: plugin activate failure cleans handles & ctx.kv blocks secrets namespace", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  await kernel.kv.set("secrets", "keys", { apiKey: "sk-secret" });
  const host = createPluginHost(kernel);

  let leakCount = 0;
  host.register("fail.plug", (ctx) => {
    ctx.on("card:created", () => { leakCount += 1; });
    assert.throws(() => ctx.kv.get("secrets", "keys"), /KV_ACCESS_DENIED/);
    throw new Error("boom");
  });
  await assert.rejects(() => host.activate("fail.plug"), /boom/);
  await kernel.cards.create({ name: "AfterFail" });
  assert.equal(leakCount, 0, "listener from failed activate must be disposed");
});

test("CE-13: NAI cache evicts true LRU (not FIFO)", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cache = createNaiCache({ kernel, maxUnstarred: 2 });
  const png = new Uint8Array([1, 2, 3, 4]);
  await cache.put({ params: { seed: "1", prompt: "p1" }, bytes: png });
  await new Promise((r) => setTimeout(r, 5));
  await cache.put({ params: { seed: "2", prompt: "p2" }, bytes: png });
  await new Promise((r) => setTimeout(r, 5));
  // Hit p1 so p1 becomes MRU, p2 becomes LRU
  assert.ok(await cache.lookup({ seed: "1", prompt: "p1" }));
  await new Promise((r) => setTimeout(r, 5));
  await cache.put({ params: { seed: "3", prompt: "p3" }, bytes: png });
  assert.ok(await cache.lookup({ seed: "1", prompt: "p1" }), "MRU p1 must survive eviction");
  assert.equal(await cache.lookup({ seed: "2", prompt: "p2" }), null, "LRU p2 must be evicted");
});

test("CE-14: Signal flushBatch isolates throwing effect so sibling effects still run", () => {
  const a = signal(0);
  let siblingRan = 0;
  const d1 = effect(() => { if (a() > 0) throw new Error("boom"); });
  const d2 = effect(() => { if (a() > 0) siblingRan += 1; });
  batch(() => { a.set(1); });
  d1(); d2();
  assert.equal(siblingRan, 1);
});

test("CE-15: splitThinkOutput recovers output after </think> even with unclosed ``` inside <think>", () => {
  const res = splitThinkOutput("<think>notes ```unclosed</think>FINAL_ANSWER");
  assert.equal(res.output, "FINAL_ANSWER");
});

test("CE-17: restorePersistedPlugins keeps sandboxed:true plugins sandboxed", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  await kernel.kv.set("plugins", "installed", [{ id: "sb.restored", code: 'await cw.kv.set("ok", 1);', active: true, sandboxed: true }]);
  const n = await restorePersistedPlugins({ kernel, plugins: host });
  assert.equal(n, 1);
  assert.equal(host.list().find((p) => p.id === "sb.restored")?.sandboxed, true);
  assert.equal(await kernel.kv.get("plugin:sb.restored", "ok"), 1);
});
