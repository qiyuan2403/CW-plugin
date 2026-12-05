import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/kernel/index.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { migrateLegacyPayload } from "../src/storage/legacy-mount.js";
import { createProductionIdealCore } from "../CW-plugin/src/pi-harness/core.js";
import { pruneForLlm } from "../CW-plugin/src/pi-harness/primitives.js";

test("Kernel CRUD, optimistic rev lock, CAS blob dedup, and CoW rollback", async () => {
  const kernel = createKernel();
  const created = await kernel.cards.create({
    name: "阿尔托莉雅",
    description: "骑士王\n手持誓约胜利之剑",
    extensions: { rp_hub_watermark: "rp-hub" },
  });
  assert.equal(created.rev, 1);
  assert.equal(created.data.extensions.rp_hub_watermark, "rp-hub");

  const img = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const av1 = await kernel.cards.setAvatar(created.id, 1, img, "image/png");
  assert.equal(av1.blob.deduplicated, false);
  const av2 = await kernel.cards.setAvatar(created.id, av1.card.rev, img, "image/png");
  assert.equal(av2.blob.deduplicated, true);
  assert.equal(av1.blob.hash, av2.blob.hash);

  await assert.rejects(
    () => kernel.cards.commit(created.id, 1, { ...av2.card.data, name: "冲突测试" }),
    (err) => err.code === "REV_CONFLICT"
  );

  const preview = await kernel.patch.preview(created.id, [
    { op: "replace_text", field: "description", find: "手持誓约胜利之剑", replace: "手持阿瓦隆与圣剑" },
  ]);
  assert.equal(preview.items[0].ok, true);

  const patched = await kernel.patch.apply(created.id, av2.card.rev, [
    { op: "replace_text", field: "description", find: "手持誓约胜利之剑", replace: "手持阿瓦隆与圣剑" },
  ]);
  assert.match(patched.card.data.description, /阿瓦隆/);

  const snaps = await kernel.snapshots.list(created.id);
  // No-op commit must NOT bump rev or create snapshot
  const noop = await kernel.cards.commit(created.id, patched.card.rev, patched.card.data, { reason: "edit-wi" });
  assert.equal(noop.rev, patched.card.rev);
  const snapsAfterNoop = await kernel.snapshots.list(created.id);
  assert.equal(snapsAfterNoop.length, snaps.length);
  assert.ok(snaps.length >= 2);
  const oldest = snaps[snaps.length - 1];
  const rolled = await kernel.snapshots.rollback(created.id, oldest.id);
  assert.match(rolled.data.description, /手持誓约胜利之剑/);
  // Rollback must NOT spawn a redundant snapshot
  const snapsAfterRollback = await kernel.snapshots.list(created.id);
  assert.equal(snapsAfterRollback.length, snaps.length);

  const exported = await kernel.cards.exportRphub(created.id);
  assert.equal(exported.ok, true);
  assert.equal(exported.payload.data.extensions.rp_hub_watermark, "rp-hub");
});

test("Imperative Plugin Host handle cleanup + Pi Harness steering & context pruning", async () => {
  const kernel = createKernel();
  const host = createPluginHost(kernel);
  const card = await kernel.cards.create({
    name: "测试角色",
    description: "第一段设定\n第二段设定",
    worldInfo: [{ comment: "王都", keys: ["王都", "城堡"], content: "A".repeat(1200) }],
  });

  host.register("pi-core-test", (ctx) => {
    ctx.on("card:committed", () => {});
    const core = createProductionIdealCore(ctx);
    core.state.cardId = card.id;
    core.state.card = card;
    return core;
  });
  const core = await host.activate("pi-core-test");
  assert.equal(host.status("pi-core-test").active, true);
  assert.equal(host.status("pi-core-test").handles, 1);

  core.state.steeringQueue.push("改成更克制的冷峻文风");
  const wbRes = await core.tools.read_slice({ target: "worldbook", keyword: "王都" });
  assert.equal(wbRes.ok, true);
  assert.equal(wbRes.count, 1);
  assert.match(pruneForLlm(card.data.worldInfo[0].content, 400), /已截断/);
  assert.equal(core.state.steeringQueue.length, 1);

  const patchRes = await core.tools.stage_patch({
    patches: [{ type: "field", field: "description", find: "第二段设定", replace: "冷静克制的第二段设定" }],
  });
  assert.equal(patchRes.ok, true);
  const applyRes = await core.tools.apply_staged_patches({ batchId: patchRes.batchId });
  assert.equal(applyRes.ok, true);
  assert.match((await kernel.cards.read(card.id)).data.description, /冷静克制的第二段设定/);

  host.deactivate("pi-core-test");
  assert.equal(host.status("pi-core-test").active, false);
  assert.equal(host.status("pi-core-test").handles, 0);
});

test("Read-only Legacy Migration Driver migrates characters and snapshots safely", async () => {
  const kernel = createKernel();
  const report = await migrateLegacyPayload({
    characters: [{ id: "old_1", name: "老卡", description: "来自 0.1.4.1" }],
    snapshots: [{ cardId: "old_1", reason: "old-vh", data: { name: "老卡 v0" }, ts: 1700000000000 }],
    options: { theme: "dark" },
  }, kernel);
  assert.equal(report.migratedCards, 1);
  assert.equal(report.migratedSnapshots, 1);
  const list = await kernel.cards.listMeta();
  assert.equal(list.length, 1);
  const snaps = await kernel.snapshots.list(list[0].id);
  assert.equal(snaps.length, 2);
});
