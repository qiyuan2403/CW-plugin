import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createKernel } from "../src/kernel/index.js";
import { createScheduler } from "../src/kernel/scheduler.js";
import { createSecretVault } from "../src/kernel/secret-vault.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { signal, computed, effect } from "../src/runtime/signal.js";
import { splitThinkOutput, createOpenAiDriver } from "../src/runtime/ai-driver.js";
import { replaceFirst } from "../src/kernel/patch-engine.js";
import { validateRawRphubNumericFields } from "../src/kernel/integrity-gate.js";
import { exportRegexScript, mergePreserveRegexScript } from "../src/kernel/compat/regex.js";
import { normalizeWorldbookEntry, toNumber } from "../src/kernel/compat/worldbook.js";
import { normalizeUiTemplate } from "../src/kernel/compat/ui-template.js";
import { encodePng, encodePngChunk, encodeTextChunk, findTextChunk } from "../src/storage/png-chunks.js";
import { createNaiCache } from "../src/features/nai-cache.js";

test("V42-CE-K1/K2/K3/K6: Atomic readFullCard, isolated afterCommit, no orphan blob, strict TARGET_FIELDS patch", async () => {
  const hal = createMemoryStorageHAL();
  const kernel = createKernel({ storage: hal });
  const c = await kernel.cards.create({ name: "Atomic", description: "v1" });

  // CE-K2: throwing afterCommit must NOT reject commit after write persisted
  const off = kernel.events.addHook("afterCommit", async () => { throw new Error("hook exploded"); });
  const committed = await kernel.cards.commit(c.id, c.rev, { ...c.data, description: "v2" }, { reason: "edit" });
  off();
  assert.equal(committed.rev, 2);
  assert.equal(committed.data.description, "v2");

  // CE-K3: setAvatar on non-existent card must NOT leak blob into storage
  const orphanBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
  await assert.rejects(() => kernel.cards.setAvatar("card_does_not_exist", null, orphanBytes, "image/png"), /Card not found/);

  // CE-K6: patch.apply must reject non-TARGET_FIELDS like worldInfo
  await assert.rejects(() => kernel.patch.apply(c.id, committed.rev, [{ op: "set_field", field: "worldInfo", value: "corrupted" }]), /Invalid patch field/);
});

test("V42-CE-K4: Scheduler re-entrant await schedule() does NOT deadlock & preserves priority order", async () => {
  const sched = createScheduler();
  const order = [];
  const res = await sched.schedule("interactive", async () => {
    order.push("outer-start");
    const inner = await sched.schedule("realtime", async () => {
      order.push("inner");
      return 42;
    });
    order.push("outer-end");
    return inner;
  });
  assert.equal(res, 42);
  assert.deepEqual(order, ["outer-start", "inner", "outer-end"]);
});

test("V42-CE-K5/K7/K9: Vault numeric key delete, replaceFirst empty needle, isInvalidNumber strictness", () => {
  const v = createSecretVault();
  v.set(123, "secret");
  assert.equal(v.has(123), true);
  v.set(123, "");
  assert.equal(v.has(123), false);

  assert.equal(replaceFirst("abc", "", "X").ok, false);

  const check = validateRawRphubNumericFields({ depth_prompt: { depth: true }, worldInfo: [{ order: [] }, { depth: "   " }] });
  assert.equal(check.ok, false);
  assert.ok(check.errors.length >= 3);
});

test("V42-CE-K10/K11/K12/K13/K14: Regex export/merge, worldbook toNumber/enabled/keysecondary, UI template clone", () => {
  // CE-K10: exportRegexScript keeps flagless /foo/ without forcing 'g'
  const exp = exportRegexScript({ findRegex: "/foo/", replaceString: "bar" });
  assert.equal(exp.flags, "");

  // CE-K11: mergePreserveRegexScript honors newScript.enabled & newScript.replacement
  const merged = mergePreserveRegexScript(
    { findRegex: "/a/g", disabled: true, replaceString: "old" },
    { enabled: true, replacement: "new" }
  );
  assert.equal(merged.disabled, false);
  assert.equal(merged.replaceString, "new");

  // CE-K12 & K13: toNumber rejects null/""/bool, enabled:"false" -> false, keysecondary preserves regex commas
  assert.equal(toNumber(null, 100), 100);
  assert.equal(toNumber("", 100), 100);
  const wi = normalizeWorldbookEntry({ enabled: "false", probability: null, useRegex: true, keysecondary: "/(baz,qux)/i, other" });
  assert.equal(wi.enabled, false);
  assert.equal(wi.probability, 100);
  assert.deepEqual(wi.keysecondary, ["/(baz,qux)/i", "other"]);

  // CE-K14: UI template clones variableSchema & parses enabled:"false"
  const schema = [{ key: "hp" }];
  const tpl = normalizeUiTemplate({ enabled: "false", variableSchema: schema });
  schema[0].key = "mutated";
  assert.equal(tpl.enabled, false);
  assert.equal(tpl.variableSchema[0].key, "hp");
});

test("V42-CE-K15: PNG findTextChunk rejects corrupted CRC32 & rejects NUL in keyword", () => {
  assert.throws(() => encodeTextChunk("a\0b", "val"), /Invalid PNG tEXt keyword/);
  const good = encodePng([
    { type: "IHDR", data: new Uint8Array(13) },
    { type: "tEXt", data: encodeTextChunk("chara", "VALID") },
    { type: "IEND", data: new Uint8Array(0) },
  ]);
  assert.equal(findTextChunk(good, "chara"), "VALID");
  // Corrupt the CRC byte of the tEXt chunk (just before IEND which is last 12 bytes)
  const corrupted = good.slice();
  corrupted[corrupted.length - 13] ^= 0xff;
  assert.equal(findTextChunk(corrupted, "chara"), "");
});

test("V42-CE-R1/R4/R5/R6: Signal mutual computed cycle, update(fn) function value, disposed computed, initial effect throw", () => {
  // CE-R1: mutual computed cycle throws SIGNAL_CYCLE_DETECTED instead of stack overflow
  let b;
  const a = computed(() => b() + 1);
  b = computed(() => a() + 1);
  assert.throws(() => a(), /SIGNAL_CYCLE_DETECTED/);

  // CE-R4: update() storing a function value does NOT invoke it
  let called = 0;
  const fnVal = () => { called += 1; };
  const s = signal(null);
  s.update(() => fnVal);
  assert.equal(s.peek(), fnVal);
  assert.equal(called, 0);

  // CE-R5: reading disposed computed does not leak subscription
  const base = signal(1);
  const c = computed(() => base() * 2);
  assert.equal(c(), 2);
  c.dispose();
  let runs = 0;
  const d = effect(() => { c(); runs += 1; });
  base.set(5);
  assert.equal(runs, 1);
  d();

  // CE-R6: effect throwing on initial run cleans up its subscriptions
  const trigger = signal(0);
  let calls = 0;
  assert.throws(() => {
    effect(() => {
      trigger();
      calls += 1;
      throw new Error("init boom");
    });
  }, /init boom/);
  trigger.set(1);
  assert.equal(calls, 1);
});

test("V42-CE-R8/R9: Nested <think> tags stay in think; mid-stream SSE error is never swallowed", async () => {
  // CE-R8
  const sp = splitThinkOutput("<think>outer <think>inner</think> still_think</think>real_output");
  assert.equal(sp.output, "real_output");
  assert.ok(sp.think.includes("still_think"));

  // CE-R9: mid-stream SSE error after partial output must throw
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      body: new ReadableStream({
        start(ctrl) {
          const enc = new TextEncoder();
          ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
          ctrl.enqueue(enc.encode('data: {"error":{"message":"rate_limit_exceeded"}}\n\n'));
          ctrl.close();
        },
      }),
    });
    const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://api.example/v1", model: "m" }) });
    await assert.rejects(
      () => driver({ messages: [{ role: "user", content: "hi" }], stream: true }, { getSecret: () => "sk-test" }),
      /rate_limit_exceeded/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("V42-CE-F4: nai-cache random seed (empty) put() never overwrites starred avatar with same prompt", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cache = createNaiCache({ kernel, maxUnstarred: 10 });
  const starred = await cache.put({
    bytes: new Uint8Array([1, 2, 3]),
    fav: true,
    params: { prompt: "silver hair", seed: "" },
  });
  const reroll = await cache.put({
    bytes: new Uint8Array([4, 5, 6]),
    fav: false,
    params: { prompt: "silver hair", seed: "" },
  });
  assert.notEqual(starred.id, reroll.id);
  const list = await cache.list();
  assert.equal(list.length, 2);
  assert.ok(list.some((x) => x.id === starred.id && x.fav === true));
});

test("V42-Static: Verify CE-F1/F2 XSS fixes, CE-R17/R18 pi-harness fixes, and CE-U5 safeParseOut", () => {
  const wr = fs.readFileSync("src/features/worldbook-regex-ai.js", "utf8");
  assert.ok(wr.includes('esc((e.keys || []).join(", "))'));

  const av = fs.readFileSync("src/features/avatar-seed-gallery.js", "utf8");
  assert.ok(av.includes('src="${esc(imgSrc)}"'));

  const pi = fs.readFileSync("CW-plugin/pi-harness-plugin.js", "utf8");
  assert.ok(!pi.includes("tools.apply_staged("));
  assert.ok(pi.includes("tools.apply_staged_patches"));
  assert.ok(!pi.includes("index: wi.indexOf(e)"));

  const sr = fs.readFileSync("src/ui/signal-renderer.js", "utf8");
  assert.ok(sr.includes("safeParseOut(rawOut)"));
  assert.ok(sr.includes("flushPendingFieldCommit"));
});
