import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { encodeCompositeKvKey, createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { encodePng, rewriteTextChunks, findTextChunk } from "../src/storage/png-chunks.js";
import { migrateLegacyPayload } from "../src/storage/legacy-mount.js";
import { createKernel } from "../src/kernel/index.js";
import { createScheduler } from "../src/kernel/scheduler.js";
import { createSecretVault } from "../src/kernel/secret-vault.js";
import { validateExportCandidate } from "../src/kernel/integrity-gate.js";
import { inspectRphubImport } from "../src/kernel/compat/rphub-profile.js";
import { buildReadonlyExportCardData } from "../src/kernel/compat/card.js";
import { normalizeWorldbookEntry, normalizeWorldbookPosition, applyWorldbookSortPreference, simulateWorldbookTriggers } from "../src/kernel/compat/worldbook.js";
import { applySafeRegex, mergePreserveRegexScript } from "../src/kernel/compat/regex.js";
import { replaceFirst, applyDiffsToCharacter, parseFindReplaceDiffs } from "../src/kernel/patch-engine.js";
import { assembleCardPromptStack } from "../src/kernel/card-verifier.js";
import { signal, computed, effect } from "../src/runtime/signal.js";
import { splitThinkOutput, createOpenAiDriver } from "../src/runtime/ai-driver.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { createPiHarnessEngine } from "../src/plugins/pi-harness-core.js";
import { activateHarnessPlugin } from "../src/plugins/harness-agent/index.js";
import { createNaiCache, computeNaiCacheKey } from "../src/features/nai-cache.js";
import { getUiTemplateValue, wrapSandboxPreviewHtml } from "../src/features/ui-template-engine.js";
import { resolveMacros } from "../src/features/prompt-lab.js";

test("Audit-M1: Storage KV key collision, MemoryHAL isolation/Blob, PNG iTXt strip, legacy quarantine", async () => {
  // KV key collision
  assert.notEqual(encodeCompositeKvKey("a:", "b"), encodeCompositeKvKey("a", ":b"));

  // MemoryHAL read isolation & Blob support
  const hal = createMemoryStorageHAL();
  await hal.kvSet("ns", "obj", { a: 1 });
  const r1 = await hal.kvGet("ns", "obj");
  r1.a = 999;
  assert.equal((await hal.kvGet("ns", "obj")).a, 1);
  const blobRes = await hal.putBlob(new Blob([new Uint8Array([1, 2, 3])]), "image/png");
  assert.ok(blobRes.hash);

  // PNG rewriteTextChunks strips pre-existing iTXt so new tEXt is not shadowed
  const enc = new TextEncoder();
  const itxtData = new Uint8Array([...enc.encode("chara"), 0, 0, 0, 0, 0, ...enc.encode("OLD_ITXT")]);
  const pngWithItxt = encodePng([
    { type: "IHDR", data: new Uint8Array(13) },
    { type: "iTXt", data: itxtData },
    { type: "IEND", data: new Uint8Array(0) },
  ]);
  const rewritten = rewriteTextChunks(pngWithItxt, { set: { chara: "NEW_TEXT" } });
  assert.equal(findTextChunk(rewritten, "chara"), "NEW_TEXT");

  // Legacy migration persists quarantine & extracts MIME
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const mig = await migrateLegacyPayload({
    characters: [{
      id: "leg_1", name: "OldCard",
      avatar: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      extensions: { unknown_junk: { evil: 1 } },
    }],
    snapshots: [],
  }, kernel);
  assert.equal(mig.migratedCards, 1);
  const qList = await kernel.quarantine.list();
  assert.ok(qList.length >= 1, "legacy migration must persist quarantine records");
});

test("Audit-M1: Kernel beforeCommit prev/re-entrancy, patch REV_CONFLICT before ops, scheduler pause, vault init", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "Init", description: "Hello" });
  let sawPrev = null, sawReRead = null;
  kernel.events.addHook("beforeCommit", async (ctx) => {
    sawPrev = ctx.prev?.name;
    const snap = await kernel.cards.read(card.id);
    sawReRead = snap?.data?.name;
    return ctx;
  });
  const next = structuredClone(card.data);
  next.name = "Updated";
  await kernel.cards.commit(card.id, card.rev, next);
  assert.equal(sawPrev, "Init");
  assert.equal(sawReRead, "Init");

  // patch.apply checks expectedRev BEFORE ops
  await assert.rejects(
    () => kernel.patch.apply(card.id, 999, [{ op: "replace", field: "description", find: "NON_EXISTENT", replace: "X" }]),
    (err) => err.code === "REV_CONFLICT"
  );

  // Scheduler background pause honors realtime pausing mid-queue
  const sched = createScheduler();
  const order = [];
  const p1 = sched.schedule("realtime", () => { order.push("rt-pause"); sched.setBackgroundPaused(true); });
  const p2 = sched.schedule("background", () => { order.push("bg"); });
  await p1;
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, ["rt-pause"]);
  sched.setBackgroundPaused(false);
  await p2;
  assert.deepEqual(order, ["rt-pause", "bg"]);

  // Secret vault validates initial entries
  const vault = createSecretVault({ "": "bad", ok: 123, empty: "" });
  assert.equal(vault.has(""), false);
  assert.equal(vault.getInternal("ok"), "123");
  assert.equal(vault.has("empty"), false);
});

test("Audit-M1: Compat worldbook/regex/patch/integrity-gate/card-verifier/workspace-ns", async () => {
  // Worldbook toBool, position prototype safety, pure sort, regex trigger
  const e = normalizeWorldbookEntry({ comment: "T", keys: "alpha, beta", enabled: "FALSE", position: "toString" });
  assert.equal(e.enabled, false);
  assert.deepEqual(e.keys, ["alpha", "beta"]);
  assert.equal(normalizeWorldbookPosition(""), 1);
  assert.equal(normalizeWorldbookPosition("constructor"), 1);
  const orig = [{ comment: "A", order: 1 }, { comment: "B", order: 2 }];
  const sorted = applyWorldbookSortPreference(orig, "idx-to-order");
  assert.equal(orig[0].order, 1, "idx-to-order must not mutate input");
  assert.equal(sorted[0].order, 10);
  const hits = simulateWorldbookTriggers([{ comment: "Rx", keys: ["/hero\\d+/i"], useRegex: true, content: "x" }], "HERO42");
  assert.equal(hits.length, 1);

  // Regex literal flags refresh on merge
  const mergedRx = mergePreserveRegexScript({ findRegex: "/foo/g", flags: "g" }, { findRegex: "/bar/i" });
  assert.equal(applySafeRegex("BAR bar", mergedRx), " bar");

  // Patch engine preserves 0/false, handles empty delete, and merges uiTemplates
  assert.equal(replaceFirst("a=1", "1", 0).value, "a=0");
  assert.equal(replaceFirst("a=true", "true", false).value, "a=false");
  const parsedDiff = parseFindReplaceDiffs("<<<<< FIND\n### personality\nremove me\n<<<<< END\n<<<<< REPLACE");
  assert.equal(parsedDiff.length, 1);
  assert.equal(parsedDiff[0].field, "personality");
  assert.equal(parsedDiff[0].replace, "");
  const patchedChar = applyDiffsToCharacter(
    { uiTemplates: [{ id: "u1", name: "Old", htmlTemplate: "<p>1</p>" }] },
    [{ field: "uiTemplates", selected: true, isFieldLevel: true, itemIndex: 0, replace: JSON.stringify({ name: "New" }) }]
  );
  const outChar = patchedChar.character || patchedChar.char || patchedChar;
  assert.equal(outChar.uiTemplates[0].htmlTemplate, "<p>1</p>");
  assert.equal(outChar.uiTemplates[0].name, "New");

  // Card export omits empty character_book & regex_scripts; integrity-gate checks export candidate
  const exp = buildReadonlyExportCardData({ name: "Clean", worldInfo: [], regexScripts: [] });
  assert.equal("character_book" in exp, false);
  assert.equal(inspectRphubImport({ data: exp }).quarantined.length, 0);
  assert.equal(validateExportCandidate({ name: "Bad", worldInfo: "not-array" }).ok, false);

  // card-verifier reports ALL dynamic before_char/after_char cache-bust warnings
  const stack = assembleCardPromptStack({
    name: "C", description: "desc",
    worldInfo: [
      { comment: "D1", position: "before_char", constant: false, keys: ["k1"], content: "abc" },
      { comment: "D2", position: "after_char", constant: false, keys: ["k2"], content: "def" },
    ],
  }, "k1 k2");
  assert.equal(stack.cacheBustWarnings.length, 2);

  // Workspace concurrent addRef serialization
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const ws = await kernel.workspaces.getActive();
  await Promise.all([
    kernel.workspaces.addRef(ws.id, { title: "Ref1", content: "c1" }),
    kernel.workspaces.addRef(ws.id, { title: "Ref2", content: "c2" }),
    kernel.workspaces.addRef(ws.id, { title: "Ref3", content: "c3" }),
  ]);
  const active = await kernel.workspaces.getActive();
  assert.equal(active.refs.length, 3);
});

test("Audit-M2: Signal dynamic cycle & error recovery, AI driver CoT/stream, PluginHost ACL/freeze, PiCore RAW barrier", async () => {
  // Signal throwing computed rethrows on repeat read AND recovers when upstream changes
  const s = signal(0);
  const c = computed(() => { if (s() === 0) throw new Error("DIV0"); return 10 / s(); });
  assert.throws(() => c(), /DIV0/);
  assert.throws(() => c(), /DIV0/);
  const seen = [];
  const dispose = effect(() => { try { seen.push(c()); } catch { seen.push("ERR"); } });
  assert.deepEqual(seen, ["ERR"]);
  s.set(2);
  assert.deepEqual(seen, ["ERR", 5]);
  dispose();

  // AI driver mismatched CoT close tag & object function.arguments
  const sp = splitThinkOutput("<think>reasoning</thinking>final answer");
  assert.equal(sp.think, "reasoning");
  assert.equal(sp.output, "final answer");

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return { choices: [{ message: { content: "", tool_calls: [{ id: "tc1", function: { name: "ping", arguments: { a: 1 } } }] } }] };
      },
    });
    const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://api.example.com/v1", model: "m" }) });
    const res = await driver({ messages: [{ role: "user", content: "hi" }], stream: false }, { getSecret: () => "sk" });
    assert.deepEqual(res.toolCalls[0].args, { a: 1 });
  } finally {
    globalThis.fetch = origFetch;
  }

  // PluginHost case-sensitive cross-plugin ACL & 3-arg undefined bypass & node-proxy deep freeze
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  host.register("victim", async (ctx) => {
    assert.throws(() => ctx.kv.get("plugin:VICTIM", "x"), /KV_ACCESS_DENIED/);
    assert.throws(() => ctx.kv.set("secrets", "k", undefined), /KV_ACCESS_DENIED/);
  });
  await host.activate("victim");
  host.registerSandboxed("sb.freeze", `if (!Object.isFrozen(cw.cards)) throw new Error("NOT_FROZEN");`);
  await host.activate("sb.freeze");

  // PiHarnessEngine RAW barrier + terminate on single call + prototype tool guard
  const trace = [];
  const engine = createPiHarnessEngine({
    tools: {
      r1: { readOnly: true, execute: async () => { trace.push("r1"); return { ok: true }; } },
      w1: { readOnly: false, execute: async () => { trace.push("w1"); return { ok: true }; } },
      r2: { readOnly: true, execute: async () => { trace.push("r2"); return { ok: true }; } },
    },
    aiInvoke: async () => ({ output: '{"tool":"done","args":{"summary":"ok"}}' }),
  });
  await engine.executeBatch([{ tool: "r1", args: {} }, { tool: "w1", args: {} }, { tool: "r2", args: {} }]);
  assert.deepEqual(trace, ["r1", "w1", "r2"]);
  const protoRes = await engine.executeBatch([{ tool: "toString", args: {} }]);
  assert.match(protoRes[0].result.error, /UNKNOWN_TOOL/);

  // harness-agent pruneToolOutput(maxChars < 4) & cardId hijack protection
  const card = await kernel.cards.create({ name: "Target" });
  const other = await kernel.cards.create({ name: "Other" });
  let hExp = null;
  host.register("harness", (ctx) => { hExp = activateHarnessPlugin(ctx); return hExp; });
  await host.activate("harness");
  assert.ok(hExp.pruneToolOutput("abcdef", 2).length < 40);
  const stepRes = await hExp.runStep({ cardId: card.id, toolName: "read_card", args: { cardId: other.id, field: "name" } });
  assert.equal(stepRes.result.value, "Target");
});

test("Audit-M3 & M4: NAI cache seed=0/LRU/scale=0, UI template ../ scope & last </body>, PromptLab single-pass/proto, Plugin static checks", async () => {
  // NAI cache seed=0, scale=0, toggleFav LRU eviction
  const k0 = await computeNaiCacheKey({ prompt: "p", seed: 0, scale: 0, cfg: 1, size: "竖图" });
  const k5 = await computeNaiCacheKey({ prompt: "p", seed: 0, scale: 5, cfg: 1, size: "竖图" });
  assert.notEqual(k0, k5);
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cache = createNaiCache({ kernel, maxUnstarred: 1 });
  const rec = await cache.put({ bytes: new Uint8Array([1, 2]), fav: false, params: { prompt: "girl", seed: 0, scale: 0 } });
  const hit = await cache.lookup({ prompt: "girl", seed: 0, scale: 0 });
  assert.ok(hit?.hit, "seed=0 must hit NAI cache");
  await cache.toggleFav(rec.id); // now starred
  await cache.put({ bytes: new Uint8Array([3, 4]), fav: false, params: { prompt: "boy", seed: 1 } });
  await cache.toggleFav(rec.id); // unstar -> should evict to maxUnstarred=1
  assert.equal((await cache.list()).length, 1);

  // UI template engine explicit ../ does NOT fall back to root
  const scopes = [{ value: { secret: "ROOT" } }, { value: { a: 1 } }, { value: { b: 2 } }];
  assert.equal(getUiTemplateValue("../secret", scopes), undefined);
  assert.equal(getUiTemplateValue("../../../secret", scopes), undefined);
  const wrapped = wrapSandboxPreviewHtml("<script>const x='</body>';</script><div>hi</div></body>");
  assert.ok(wrapped.indexOf("window.triggerSlash") > wrapped.indexOf("<div>hi</div>"));

  // PromptLab proto safety & single-pass expansion
  assert.equal(resolveMacros("{{constructor}} {{toString}}", { data: { name: "Alice" } }), "{{constructor}} {{toString}}");
  assert.equal(resolveMacros("{{description}}", { data: { description: "{{user}}" } }, "Bob"), "{{user}}");

  // External plugins syntax & key invariants
  const piCode = fs.readFileSync("CW-plugin/pi-harness-plugin.js", "utf-8");
  assert.doesNotThrow(() => new Function(piCode));
  assert.ok(piCode.includes("includeUsage: true"));
  assert.ok(piCode.includes("wireImageUrl"));
  assert.ok(piCode.includes('"/card":'));
  assert.ok(piCode.includes('"/context":'));

  const vdbCode = fs.readFileSync("CW-plugin/vector-db-plugin.js", "utf-8");
  assert.doesNotThrow(() => new Function(vdbCode));
  assert.ok(vdbCode.includes("loadStatePromise"));

  const mcCode = fs.readFileSync("CW-plugin/mobile-console-plugin.js", "utf-8");
  assert.doesNotThrow(() => new Function(mcCode));
  assert.ok(mcCode.indexOf("const modal =") < mcCode.indexOf("const origConsole ="), "modal must be declared before console hook");
});
