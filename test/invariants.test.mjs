import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createEventBus } from "../src/kernel/event-bus.js";
import { flexMatch, replaceFirst } from "../src/kernel/patch-engine.js";
import { signal, effect, computed } from "../src/runtime/signal.js";
import { injectCharaDataIntoPng, extractCharaDataFromPng } from "../src/storage/png-chara.js";

test("I1: Concurrent commits with identical expectedRev serialize strictly (zero TOCTOU lost update)", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "RaceCard", description: "v1" });
  const [r1, r2] = await Promise.allSettled([
    kernel.cards.commit(card.id, 1, { ...card.data, description: "writer_A" }, { reason: "editA" }),
    kernel.cards.commit(card.id, 1, { ...card.data, description: "writer_B" }, { reason: "editB" }),
  ]);
  assert.equal(r1.status, "fulfilled");
  assert.equal(r2.status, "rejected");
  assert.equal(r2.reason?.code, "REV_CONFLICT");
  const finalCard = await kernel.cards.read(card.id);
  assert.equal(finalCard.rev, 2);
  assert.equal(finalCard.data.description, "writer_A");
});

test("I2: cards.remove() cascades deletion to quarantine records (zero orphan leak)", async () => {
  const hal = createMemoryStorageHAL();
  const kernel = createKernel({ storage: hal });
  const card = await kernel.cards.create({ name: "QCard", unknown_evil_field: { x: 1 } });
  assert.equal((await hal.listQuarantine(card.id)).length, 1);
  await kernel.cards.remove(card.id);
  assert.equal((await hal.listQuarantine(card.id)).length, 0);
});

test("I3: Zero top-level symbol collisions across all src/ modules (flat-IIFE equivalence)", () => {
  const root = process.cwd();
  const decls = new Map();
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js")) {
        const rel = path.relative(root, p);
        const txt = fs.readFileSync(p, "utf-8");
        for (const m of txt.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) {
          if (!decls.has(m[1])) decls.set(m[1], []);
          decls.get(m[1]).push(rel);
        }
      }
    }
  })(path.join(root, "src"));
  const collisions = [...decls.entries()].filter(([, files]) => files.length > 1);
  assert.deepEqual(collisions, []);
});

test("I4: Signal diamond dependency is glitch-free (a -> b,c -> effect never sees mixed state)", () => {
  const a = signal(1);
  const b = computed(() => a() * 2);
  const c = computed(() => a() * 3);
  const observed = [];
  const dispose = effect(() => {
    observed.push([b(), c()]);
  });
  a.set(2);
  dispose();
  b.dispose();
  c.dispose();
  assert.deepEqual(observed, [[2, 3], [4, 6]]);
});

test("I5: flexMatch preserves line prefix on trailing-whitespace partial substring match", () => {
  const haystack = "IMPORTANT_PREFIX: hello world\nsecond line";
  const needle = "hello world ";
  const m = flexMatch(needle, haystack);
  assert.equal(m.ok, true);
  assert.equal(m.matched, "hello world");
  const rep = replaceFirst(haystack, m.matched, "goodbye");
  assert.equal(rep.value, "IMPORTANT_PREFIX: goodbye\nsecond line");
});

test("I6: PNG V3 -> V2 re-injection removes stale ccv3 so extract reads new chara", () => {
  const minPng = new Uint8Array([
    137,80,78,71,13,10,26,10,
    0,0,0,13,73,72,68,82, 0,0,0,1,0,0,0,1,8,2,0,0,0, 144,119,83,222,
    0,0,0,12,73,68,65,84, 8,215,99,248,255,255,63,0,5,254,2,254, 167,53,129,132,
    0,0,0,0,73,69,78,68, 174,66,96,130
  ]);
  const v3Png = injectCharaDataIntoPng(minPng, { spec: "chara_card_v3", spec_version: "3.0", data: { name: "OLD_V3_NAME" } });
  const v2Png = injectCharaDataIntoPng(v3Png, { spec: "chara_card_v2", spec_version: "2.0", data: { name: "NEW_V2_NAME" } });
  const extracted = extractCharaDataFromPng(v2Png);
  assert.equal(extracted?.data?.name, "NEW_V2_NAME");
});

test("I7: EventBus runHooks survives self-unsubscribing hook without skipping next hook", async () => {
  const bus = createEventBus();
  const order = [];
  let unsub1;
  unsub1 = bus.addHook("test", (v) => {
    order.push("hook1");
    unsub1();
    return v + 1;
  });
  bus.addHook("test", (v) => {
    order.push("hook2");
    return v + 10;
  });
  const out = await bus.runHooks("test", 0);
  assert.deepEqual(order, ["hook1", "hook2"]);
  assert.equal(out, 11);
});
