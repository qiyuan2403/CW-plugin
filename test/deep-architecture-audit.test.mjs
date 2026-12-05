import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL, createDexieStorageHAL } from "../src/storage/dexie-schema.js";
import { createRphubSourceIndex } from "../src/kernel/rphub-source-index.js";
import { signal, computed, effect } from "../src/runtime/signal.js";

test("DeepAudit-1: Re-entrant mutating commit inside beforeCommit rejects immediately instead of deadlocking", async () => {
  const k = createKernel({ storage: createMemoryStorageHAL() });
  const c = await k.cards.create({ name: "A" });
  k.events.addHook("beforeCommit", async (ctx) => {
    await k.cards.commit(c.id, null, { ...ctx.next, name: "Nested" });
    return ctx;
  });
  await assert.rejects(
    () => k.cards.commit(c.id, c.rev, { ...c.data, name: "B" }),
    /REENTRANT_LOCK_IN_BEFORE_COMMIT/
  );
});

test("DeepAudit-2: Auto-snapshot commit uses O(1) getLatestSnapshot (zero O(N^2) full-history listSnapshots)", async () => {
  const hal = createMemoryStorageHAL();
  let listCalls = 0, latestCalls = 0;
  const instrumented = {
    ...hal,
    listSnapshots: async (id) => { listCalls++; return hal.listSnapshots(id); },
    getLatestSnapshot: async (id) => { latestCalls++; return hal.getLatestSnapshot(id); },
  };
  const k = createKernel({ storage: instrumented });
  let c = await k.cards.create({ name: "Heavy", description: "X".repeat(2000) });
  for (let i = 0; i < 20; i++) {
    c = await k.cards.commit(c.id, c.rev, { ...c.data, description: "X".repeat(2000) + i }, { reason: "patch" });
  }
  assert.equal(listCalls, 0, "commitInternalUnlocked must not call listSnapshots when getLatestSnapshot exists");
  assert.equal(latestCalls, 20);
});

test("DeepAudit-3: Signal effect observes computed value -> error -> recovery transitions without freezing", () => {
  const x = signal(0);
  const inv = computed(() => { if (x() === 0) throw new Error("zero"); return 100 / x(); });
  const seen = [];
  const dispose = effect(() => {
    try { seen.push(inv()); } catch (e) { seen.push(`ERR:${e.message}`); }
  });
  x.set(4);
  x.set(0);
  x.set(5);
  dispose();
  assert.deepEqual(seen, ["ERR:zero", 25, "ERR:zero", 20]);
});

test("DeepAudit-4: rphubSource.importLocal serializes concurrent writes (zero lost updates) & omits persisted lower", async () => {
  const hal = createMemoryStorageHAL();
  let inFlight = 0, maxInFlight = 0;
  const delayedKv = {
    async get(ns, k) {
      if (k === "chunks") {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 8));
        inFlight--;
      }
      return hal.kvGet(ns, k);
    },
    set: (ns, k, v) => hal.kvSet(ns, k, v),
  };
  const idx = createRphubSourceIndex({ kv: delayedKv });
  await Promise.all([
    idx.importLocal("a.js", "function alpha() { return 1; }"),
    idx.importLocal("b.js", "function beta() { return 2; }"),
  ]);
  const st = await idx.status();
  assert.equal(maxInFlight, 1, "concurrent importLocal calls must serialize strictly");
  assert.equal(st.files.length, 2);
  assert.equal(st.chunkCount, 2);
  const rawChunks = await hal.kvGet("rphub_source", "chunks");
  assert.equal("lower" in rawChunks[0], false, "chunks persisted to KV must not duplicate lower string");
  const searchRes = await idx.search("ALPHA");
  assert.equal(searchRes.hits.length, 1);
});

test("DeepAudit-5: DexieHAL vs MemoryHAL differential equivalence on KV key coercion & Blob copy isolation", async () => {
  const kvStore = new Map(), blobStore = new Map();
  const mockDexie = {
    meta: { toArray: async () => [] },
    shards: {},
    blobs: {
      get: async (h) => blobStore.get(h),
      put: async (rec) => { blobStore.set(rec.hash, rec); },
    },
    snapshots: { where: () => ({ equals: () => ({ toArray: async () => [] }) }) },
    quarantine: {},
    kv: {
      get: async ([n, k]) => kvStore.get(`${typeof n}:${n}|${typeof k}:${k}`),
      put: async (rec) => { kvStore.set(`${typeof rec.ns}:${rec.ns}|${typeof rec.key}:${rec.key}`, rec); },
      delete: async ([n, k]) => { kvStore.delete(`${typeof n}:${n}|${typeof k}:${k}`); },
    },
  };
  const dHal = createDexieStorageHAL(mockDexie);
  const mHal = createMemoryStorageHAL();

  // Numeric vs string KV keys must behave identically
  await dHal.kvSet("ns", 123, "v1");
  await mHal.kvSet("ns", 123, "v1");
  assert.equal(await dHal.kvGet("ns", "123"), await mHal.kvGet("ns", "123"));

  // Caller mutating Uint8Array after putBlob must not corrupt stored blob
  const buf = new Uint8Array([10, 20, 30]);
  const rD = await dHal.putBlob(buf, "image/png");
  const rM = await mHal.putBlob(buf, "image/png");
  buf[0] = 255;
  assert.equal((await dHal.getBlob(rD.hash)).data[0], 10);
  assert.equal((await mHal.getBlob(rM.hash)).data[0], 10);
});

test("DeepAudit-6: Static guards for ObjectURL coalescing, serialized Pi saveTree, and normalized imports", () => {
  const sr = fs.readFileSync("src/ui/signal-renderer.js", "utf-8");
  assert.ok(sr.includes("avatarUrlPending"), "resolveAvatarUrl must coalesce concurrent fetches");
  assert.ok(sr.includes("row.dataset.avatarHash"), "sidebar avatar render must guard against stale async overwrites");
  assert.ok(sr.includes("__cwPreviewUrl"), "import preview modal must track and revoke preview objectURL");

  const pi = fs.readFileSync("CW-plugin/pi-harness-plugin.js", "utf-8");
  assert.ok(pi.includes("kvQueue") && pi.includes("const enqueue ="), "pi-harness store must serialize KV writes");
  assert.ok(!pi.includes("rawResult: JSON.stringify(result), statusText:"), "tool nodes must not triple-store rawResult alongside llmContent+uiDetails");

  const wt = fs.readFileSync("src/features/worldbook-tools.js", "utf-8");
  const wr = fs.readFileSync("src/features/worldbook-regex-ai.js", "utf-8");
  assert.ok(wt.includes("normalizeWorldbookEntry") && wr.includes("normalizeRegexScript") && wr.includes("normalizeUiTemplate"));
});
