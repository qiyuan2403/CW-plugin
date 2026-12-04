import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { diffText } from "../src/kernel/patch-engine.js";

test("Production Ideal v2-1: Single-transaction Fossil reverse-delta commits achieve 1 tx/commit & 0 orphan chunks on delete", async () => {
  const raw = createMemoryStorageHAL();
  let writeTxCount = 0;
  let chunkWriteCount = 0;
  const hal = {
    ...raw,
    putCardWithSnapshotAtomic: async (m, s, snap) => { writeTxCount += 1; return raw.putCardWithSnapshotAtomic(m, s, snap); },
    putCardAtomic: async (m, s) => { writeTxCount += 1; return raw.putCardAtomic(m, s); },
    putSnapshot: async (snap) => { writeTxCount += 1; return raw.putSnapshot(snap); },
    putChunk: async (h, r) => { chunkWriteCount += 1; return raw.putChunk(h, r); },
  };
  const kernel = createKernel({ storage: hal });

  const worldInfo = Array.from({ length: 40 }, (_, i) => ({
    uid: i + 1, comment: `世界书_${i}`, keys: [`k_${i}`],
    content: `设定片段_${i}_`.repeat(30), enabled: true, constant: i < 2, position: i < 2 ? "before_char" : "at_depth", order: 100 + i,
  }));
  let card = await kernel.cards.create({ name: "测试卡", description: "核心设定".repeat(40), first_mes: "v0", worldInfo });
  for (let i = 1; i <= 25; i++) {
    const next = structuredClone(card.data);
    if (i % 2 === 0) next.first_mes += `\n第${i}轮`;
    else next.worldInfo[i % 40].content += ` [e${i}]`;
    card = await kernel.cards.commit(card.id, card.rev, next, { reason: "patch" });
  }

  // 1 create + 25 commits = exactly 26 single-transaction writes, 0 chunk writes!
  assert.equal(writeTxCount, 26, `Expected 26 atomic write txs, got ${writeTxCount}`);
  assert.equal(chunkWriteCount, 0, "Reverse-delta snapshots must not touch legacy chunks store");

  // Verify lossless rollback to mid-history rev 14 (crossing checkpoint boundary at rev 10 & 20)
  const snaps = await kernel.snapshots.list(card.id);
  assert.equal(snaps.length, 26);
  const rev14 = snaps.find((s) => s.rev === 14);
  assert.ok(rev14?.data?.first_mes.includes("第12轮"));
  assert.ok(!rev14?.data?.first_mes.includes("第14轮"));
  const rolled = await kernel.snapshots.rollback(card.id, rev14.id);
  assert.equal(rolled.data.first_mes, rev14.data.first_mes);

  // Verify 0 orphan chunks after delete
  await kernel.cards.remove(card.id);
  assert.equal(raw.chunkStats().count, 0);
  assert.equal(raw.chunkStats().bytes, 0);
});

test("Production Ideal v2-2: Myers O(ND) diff produces exact minimal diff on 18 KB Chinese card (>4e6 LCS cliff)", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `第${i + 1}段：废土星火记录着编号 ${i * 17} 的异常信号与记忆残片。`);
  const fromText = lines.join("\n");
  const mod = lines.slice();
  mod[2] = mod[2].replace("异常信号", "核心指令");
  mod[150] = mod[150] + "【新增规则】";
  const toText = mod.join("\n");

  const parts = diffText(fromText, toText);
  const rebuilt = parts.filter((p) => p.type !== "del").map((p) => p.text).join("");
  const delChars = parts.filter((p) => p.type === "del").reduce((s, p) => s + p.text.length, 0);
  assert.equal(rebuilt, toText, "Myers diff must reconstruct target text losslessly");
  assert.ok(delChars <= 12, `Expected minimal deletion (<=12 chars), got ${delChars} chars`);
});

test("Production Ideal v2-3: Persisted incremental search index cold-boots from KV with 0 card reads", async () => {
  const storage = createMemoryStorageHAL();
  const k1 = createKernel({ storage });
  for (let i = 1; i <= 10; i++) {
    await k1.cards.create({ name: `角色_${i}`, description: `星火协议编号 alpha_${i}` });
  }
  const r1 = await k1.search.query("alpha_7");
  assert.equal(r1.hits.length, 1);
  await k1.search.persistNow();

  // Simulate cold boot with a fresh kernel on the same storage; instrument getShard to count card reads
  let shardReads = 0;
  const instrumented = {
    ...storage,
    getShard: async (id) => { shardReads += 1; return storage.getShard(id); },
  };
  const k2 = createKernel({ storage: instrumented });
  const r2 = await k2.search.query("alpha_7");
  assert.equal(r2.hits.length, 1);
  assert.equal(shardReads, 0, `Expected 0 card shard reads on persisted cold boot, got ${shardReads}`);
});

test("Production Ideal v2-4: Unified Capability SDK exposes esc, diffText, and tokenizeForIndex on kernel.utils", () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  assert.equal(kernel.utils.esc("<script>&"), "&lt;script&gt;&amp;");
  assert.equal(typeof kernel.utils.diffText, "function");
  assert.ok(kernel.utils.tokenizeForIndex("星火协议").has("星火"));
});
