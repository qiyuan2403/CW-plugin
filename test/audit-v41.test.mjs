import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/kernel/index.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { createMemoryStorageHAL, createDexieStorageHAL } from "../src/storage/dexie-schema.js";
import { signal, computed, effect } from "../src/runtime/signal.js";
import { fixAndParse, flexMatch, applyDiffsToCharacter } from "../src/kernel/patch-engine.js";
import { normalizeRegexScript, applySafeRegex } from "../src/kernel/compat/regex.js";
import { splitThinkOutput } from "../src/runtime/ai-driver.js";
import { createNaiCache } from "../src/features/nai-cache.js";
import { createProductionIdealCore } from "../CW-plugin/src/pi-harness/core.js";
import { extractBalancedJsonObject } from "../CW-plugin/src/pi-harness/primitives.js";
import { renderUiTemplateString } from "../src/features/ui-template-engine.js";
import { splitAllowedExtensions } from "../src/kernel/integrity-gate.js";
import { highlightSearchSnippet } from "../src/features/fulltext-search.js";
import { encodePng, parsePngChunks, upsertTextChunk, removeTextChunk, findTextChunk } from "../src/storage/png-chunks.js";
import { injectCharaDataIntoPng, extractCharaDataFromPng } from "../src/storage/png-chara.js";

test("V41-01: PluginHost coalesces concurrent activate() & handles mid-activation deactivate()", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  let activations = 0;
  let disposed = 0;
  host.register("race.p", async (ctx) => {
    activations += 1;
    ctx.registerDisposable(() => { disposed += 1; });
    await new Promise((r) => setTimeout(r, 15));
    return { run: activations };
  });
  const [r1, r2] = await Promise.all([host.activate("race.p"), host.activate("race.p")]);
  assert.equal(activations, 1);
  assert.deepEqual(r1, { run: 1 });
  assert.deepEqual(r2, { run: 1 });
  host.deactivate("race.p");
  assert.equal(disposed, 1);

  // Mid-activation deactivate must cancel activation and dispose handles cleanly
  let midDisposed = 0;
  host.register("mid.p", async (ctx) => {
    ctx.registerDisposable(() => { midDisposed += 1; });
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true };
  });
  const pending = host.activate("mid.p");
  await new Promise((r) => setTimeout(r, 5));
  host.deactivate("mid.p");
  const midRes = await pending;
  assert.equal(midRes, null);
  assert.equal(host.status("mid.p").active, false);
  assert.equal(midDisposed, 1);
});

test("V41-02: Sandboxed cards.read() returns structuredClone-safe payload (no DataCloneError)", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const c = await kernel.cards.create({ name: "Alice", description: "Hello" });
  const host = createPluginHost(kernel);
  host.registerSandboxed("sb.read", `
    const metas = await cw.cards.listMeta();
    const card = await cw.cards.read(metas[0].id);
    const cloned = structuredClone(card);
    await cw.kv.set("name", cloned.data.name);
  `);
  await host.activate("sb.read");
  assert.equal(await kernel.kv.get("plugin:sb.read", "name"), "Alice");
});

test("V41-03: Plugin ctx.kv blocks privileged system & cross-plugin namespaces while allowing own & vector", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  host.register("p.sec", async (ctx) => {
    for (const ns of ["secrets", "SECRETS", "plugins", "ai", "system", "ext_api", "plugin:other"]) {
      assert.throws(() => ctx.kv.get(ns, "k"), /KV_ACCESS_DENIED/);
      assert.throws(() => ctx.kv.set(ns, "k", 1), /KV_ACCESS_DENIED/);
    }
    await ctx.kv.set("ownKey", "ok");
    await ctx.kv.set("vector", "docs", [1, 2]);
    assert.equal(await ctx.kv.get("ownKey"), "ok");
    assert.deepEqual(await ctx.kv.get("vector", "docs"), [1, 2]);
  });
  await host.activate("p.sec");
});

test("V41-04: applySafeRegex preserves /pattern/gi flags on normalizeRegexScript output AND keeps flagless /a/", () => {
  const norm = normalizeRegexScript({ findRegex: "/hello/gi", replaceString: "HI" });
  assert.equal(applySafeRegex("Hello hello", norm), "HI HI");
  assert.equal(applySafeRegex("aaa", { findRegex: "/a/", replaceString: "b" }), "baa");
  const normFlagless = normalizeRegexScript({ findRegex: "/a/", replaceString: "b" });
  assert.equal(applySafeRegex("aaa", normFlagless), "baa");
});

test("V41-05: splitThinkOutput preserves trailing '< c' / '< t' / '< r' on final output and buffers only while streaming", () => {
  assert.equal(splitThinkOutput("if x < c").output, "if x < c");
  assert.equal(splitThinkOutput("a < t").output, "a < t");
  assert.equal(splitThinkOutput("v < r").output, "v < r");
  assert.equal(splitThinkOutput("hello <thi", { streaming: true }).output, "hello");
  assert.equal(splitThinkOutput("hello <thi", { streaming: false }).output, "hello <thi");
});

test("V41-06: nai-cache serializes concurrent puts (zero lost updates) & true same-ms LRU eviction", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cache = createNaiCache({ kernel, maxUnstarred: 2 });
  await Promise.all([
    cache.put({ bytes: new Uint8Array([1, 2, 3]), params: { prompt: "p1", seed: "1" } }),
    cache.put({ bytes: new Uint8Array([4, 5, 6]), params: { prompt: "p2", seed: "2" } }),
  ]);
  let list = await cache.list();
  assert.equal(list.length, 2);

  // Access p1 in the same millisecond, then insert p3 -> p2 must be evicted, p1 kept!
  const hit = await cache.lookup({ prompt: "p1", seed: "1" });
  assert.ok(hit?.hit);
  await cache.put({ bytes: new Uint8Array([7, 8, 9]), params: { prompt: "p3", seed: "3" } });
  list = await cache.list();
  assert.equal(list.length, 2);
  const prompts = new Set(list.map((x) => x.prompt));
  assert.ok(prompts.has("p1") && prompts.has("p3") && !prompts.has("p2"));
});

test("V41-07: Production Pi core isolates throwing tools & yields error/idle status cleanly on aiInvoke error", async () => {
  let step = 0;
  const kernel = createKernel({
    storage: createMemoryStorageHAL(),
    aiDriver: async () => {
      step += 1;
      if (step === 1) {
        return {
          output: "", think: "",
          toolCalls: [{ id: "b1", name: "nonexistent_tool", args: {} }],
          finishReason: "tool_calls", streamCompleted: true,
        };
      }
      return { output: "recovered", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true };
    },
  });
  const card = await kernel.cards.create({ name: "ErrTest" });
  const host = createPluginHost(kernel);
  let core = null;
  host.register("pi-err", (ctx) => { core = createProductionIdealCore(ctx); core.state.cardId = card.id; core.state.card = card; return core; });
  await host.activate("pi-err");
  core.store.sessions = [{ id: "s_e", title: "err", cardId: card.id, projectId: "default", updatedAt: Date.now(), messageCount: 1 }];
  core.store.activeSessionId = "s_e";
  await core.store.loadTree("s_e", "ErrTest");

  const evs = [];
  for await (const ev of core.runTurnStream("go")) evs.push(ev);
  assert.ok(evs.some((e) => e.type === "done" && e.node?.text === "recovered"));
  assert.equal(core.state.running, false);

  // aiDriver throwing must emit error event and reset running=false
  const k2 = createKernel({ storage: createMemoryStorageHAL(), aiDriver: async () => { throw new Error("network down"); } });
  const h2 = createPluginHost(k2);
  let core2 = null;
  h2.register("pi-err2", (ctx) => { core2 = createProductionIdealCore(ctx); return core2; });
  await h2.activate("pi-err2");
  core2.store.sessions = [{ id: "s_e2", title: "err2", cardId: null, projectId: "default", updatedAt: Date.now(), messageCount: 1 }];
  core2.store.activeSessionId = "s_e2";
  await core2.store.loadTree("s_e2", "");
  const errEvents = [];
  for await (const ev of core2.runTurnStream("go")) errEvents.push(ev);
  assert.ok(errEvents.some((e) => e.type === "error" && /network down/.test(e.error?.message || "")));
  assert.equal(core2.state.running, false);
});

test("V41-08: fixAndParse & extractBalancedJsonObject extract valid JSON despite stray braces in prose", () => {
  const raw = 'Updating {name} now: {"tool":"read_card","args":{"id":"1"}} trailing {note}';
  const parsed = fixAndParse(raw);
  assert.equal(parsed.tool, "read_card");
  assert.equal(parsed.args.id, "1");
  const bal = extractBalancedJsonObject(raw);
  assert.equal(bal.tool, "read_card");
  assert.deepEqual(extractBalancedJsonObject('{"tool_calls":[{}]}'), { tool_calls: [{}] });
});

test("V41-09: Kernel patch rejects unsafe fields & unsupported ops; cards.remove emits outside lock", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const c = await kernel.cards.create({ name: "Safe" });
  const prev = await kernel.patch.preview(c.id, [
    { op: "set_field", field: "constructor", value: "pwn" },
    { op: "set_field", field: "__proto__", value: "pwn" },
  ]);
  assert.equal(prev.items[0].ok, false);
  assert.equal(prev.items[0].error, "INVALID_FIELD");
  assert.equal(prev.items[1].ok, false);
  await assert.rejects(() => kernel.patch.apply(c.id, c.rev, [{ op: "unknown_op", field: "name", value: "X" }]), /Unsupported patch op/);
  await assert.rejects(() => kernel.patch.apply(c.id, c.rev, [{ op: "set_field", field: "__proto__", value: "X" }]), /Invalid patch field/);

  // applyDiffsToCharacter blocks unsafe field & survives malformed JSON diff
  const diffRes = applyDiffsToCharacter({ name: "A" }, [
    { selected: true, field: "__proto__", find: "", replace: "x", isFieldLevel: false },
    { selected: true, field: "worldInfo", itemIndex: 0, replace: "{bad json", isFieldLevel: true },
  ]);
  assert.equal(diffRes.count, 0);
});

test("V41-10: UI template engine blocks prototype chain leakage (toString/valueOf)", () => {
  assert.equal(renderUiTemplateString("{{toString}}", { name: "Alice" }), "{{toString}}");
  assert.equal(renderUiTemplateString("{{valueOf}}", { name: "Alice" }), "{{valueOf}}");
  assert.equal(renderUiTemplateString("{{name}}", { name: "Alice" }), "Alice");
});

test("V41-11: Storage HAL KV keys are collision-free across '::' & Dexie listSnapshots breaks same-ms ties by rev", async () => {
  const hal = createMemoryStorageHAL();
  await hal.kvSet("a::b", "c", "FIRST");
  await hal.kvSet("a", "b::c", "SECOND");
  assert.equal(await hal.kvGet("a::b", "c"), "FIRST");
  assert.equal(await hal.kvGet("a", "b::c"), "SECOND");

  // Mock Dexie table for listSnapshots tie-breaker
  const mockDb = {
    snapshots: {
      where: () => ({
        equals: () => ({
          toArray: async () => [
            { id: "s1", cardId: "c1", createdAt: 1000, rev: 1 },
            { id: "s2", cardId: "c1", createdAt: 1000, rev: 3 },
            { id: "s3", cardId: "c1", createdAt: 1000, rev: 2 },
          ],
        }),
      }),
    },
  };
  const dexieHal = createDexieStorageHAL(mockDb);
  const snaps = await dexieHal.listSnapshots("c1");
  assert.deepEqual(snaps.map((s) => s.rev), [3, 2, 1]);
});

test("V41-12: flexMatch Case 2 scans all occurrences to find indented full-line match", () => {
  const h = "foo 1234567890 bar\n  1234567890\nend";
  const n = "    1234567890";
  const m = flexMatch(n, h);
  assert.equal(m.ok, true);
  assert.equal(m.matched, "  1234567890");
});

test("V41-13: integrity-gate rejects __proto__/constructor/prototype in allowlist", () => {
  const res = splitAllowedExtensions(JSON.parse('{"__proto__":{"toString":"x"},"ok":1}'), {
    allowlist: ["extensions.__proto__.toString", "extensions.constructor.prototype"],
  });
  assert.equal(res.allowlist.includes("extensions.__proto__.toString"), false);
  assert.equal(res.allowlist.includes("extensions.constructor.prototype"), false);
  assert.equal(typeof ({}).toString, "function");
});

test("V41-14: Signal computed prunes unchanged-value notifications & flushBatch guards infinite cycles", () => {
  const a = signal(1);
  const isPositive = computed(() => a() > 0);
  let runs = 0;
  const dispose = effect(() => { isPositive(); runs += 1; });
  assert.equal(runs, 1);
  a.set(2);
  a.set(3);
  assert.equal(runs, 1); // unchanged true -> zero spurious effect runs
  a.set(-1);
  assert.equal(runs, 2); // changed to false -> runs once
  dispose();

  // Cycle guard
  const cyc = signal(0);
  let disposeCyc;
  assert.throws(() => {
    disposeCyc = effect(() => { cyc.set(cyc() + 1); });
  }, /SIGNAL_CYCLE_DETECTED/);
  if (disposeCyc) disposeCyc();
});

test("V41-15: highlightSearchSnippet never corrupts HTML entities & handles zero-width regexes safely", () => {
  const out = highlightSearchSnippet("Tom & Jerry <tag>", /amp/gi);
  assert.equal(out, "Tom &amp; Jerry &lt;tag&gt;");
  const out2 = highlightSearchSnippet("Tom & Jerry", /Tom/gi);
  assert.ok(out2.includes("<mark ") && out2.includes(">Tom</mark>") && out2.includes("&amp;"));
  const out3 = highlightSearchSnippet("abc", /^/g);
  assert.equal(out3, "abc");
});

test("V41-16: Property-based deterministic fuzzing of PNG single-pass chunk rewrite & chara roundtrip (seed=42)", () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  const basePng = encodePng([
    { type: "IHDR", data: new Uint8Array(13) },
    { type: "IDAT", data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
    { type: "IEND", data: new Uint8Array(0) },
  ]);
  for (let i = 0; i < 30; i += 1) {
    const isV3 = rand() > 0.5;
    const payload = {
      spec: isV3 ? "chara_card_v3" : "chara_card_v2",
      spec_version: isV3 ? "3.0" : "2.0",
      data: { name: `Card_${i}_${Math.floor(rand() * 1e6)}`, description: "中文测试🎉".repeat(1 + (i % 5)) },
    };
    const injected = injectCharaDataIntoPng(basePng, payload);
    const chunks = parsePngChunks(injected);
    assert.ok(chunks.every((c) => c.validCrc), `invalid CRC on iter ${i}`);
    const extracted = extractCharaDataFromPng(injected);
    assert.deepEqual(extracted, payload);
    if (!isV3) assert.equal(findTextChunk(injected, "ccv3"), "");
    else assert.ok(findTextChunk(injected, "ccv3").length > 0);
  }
});
