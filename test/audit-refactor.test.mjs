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
