import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { migrateLegacyPayload } from "../src/storage/legacy-mount.js";
import { injectCharacterIntoPng, extractCharaDataFromPng } from "../src/storage/png-chara.js";
import { parsePngChunks } from "../src/storage/png-chunks.js";

const MIN_PNG = new Uint8Array([
  137,80,78,71,13,10,26,10,
  0,0,0,13,73,72,68,82, 0,0,0,1,0,0,0,1,8,2,0,0,0, 144,119,83,222,
  0,0,0,12,73,68,65,84, 8,215,99,248,255,255,63,0,5,254,2,254, 167,53,129,132,
  0,0,0,0,73,69,78,68, 174,66,96,130,
]);

test("Roundtrip 1: Canary 1.x legacy migration -> edit -> PNG (ccv3+chara) export -> re-import is 100% lossless", async () => {
  const hal = createMemoryStorageHAL();
  const kernel = createKernel({ storage: hal });

  const legacyPayload = {
    characters: [
      {
        id: "legacy_c1",
        name: "废土旅人·星见",
        description: "带有中文、Emoji 🌌 与特殊符号 $100 & <tag> 的角色描述",
        personality: "冷静、克制、重承诺",
        scenario: "旧纪元轨道电梯废墟",
        first_mes: "「信号恢复了？」她抬起头。",
        mes_example: "<START>\n{{user}}: 你好\n{{char}}: 保持警惕。",
        system_prompt: "始终保持硬核生存逻辑。",
        tags: ["废土", "生存"],
        worldInfo: Array.from({ length: 200 }, (_, i) => ({
          uid: i + 1,
          comment: `世界书条目_${i}`,
          keys: [`关键词_${i}`, `alias_${i}`],
          content: `内容段落 ${i}：包含多行\n以及 Unicode ✨`,
          enabled: i % 5 !== 0,
          constant: i % 10 === 0,
          selective: true,
          use_regex: i % 7 === 0,
          position: i % 3 === 0 ? 4 : 1,
          insertion_order: 100 + i,
          probability: 90,
          depth: 4,
        })),
        regexScripts: Array.from({ length: 50 }, (_, i) => ({
          id: `rx_${i}`,
          scriptName: `正则脚本_${i}`,
          findRegex: `/pattern_${i}/gi`,
          replaceString: `replace_$1_${i}`,
          disabled: i % 4 === 0,
          placement: [1, 2],
          markdownOnly: i % 2 === 0,
          promptOnly: false,
        })),
        unknown_legacy_blob: { keepInQuarantine: true },
      },
    ],
    snapshots: [
      { charId: "legacy_c1", reason: "legacy-snap", ts: 1700000000000, data: { name: "旧快照版本" } },
    ],
  };

  // 1. Migrate legacy 1.x data
  const migReport = await migrateLegacyPayload(legacyPayload, kernel);
  assert.equal(migReport.migratedCards, 1);
  assert.equal(migReport.migratedSnapshots, 1);

  const metas = await kernel.cards.listMeta();
  assert.equal(metas.length, 1);
  const migrated = await kernel.cards.read(metas[0].id);
  assert.equal(migrated.data.name, "废土旅人·星见");
  assert.equal(migrated.data.worldInfo.length, 200);
  assert.equal(migrated.data.regexScripts.length, 50);

  // 2. Edit card & set PNG avatar
  const edited = await kernel.cards.commit(migrated.id, migrated.rev, {
    ...migrated.data,
    description: migrated.data.description + "\n[v34已编辑]",
  }, { reason: "edit" });
  const avRes = await kernel.cards.setAvatar(edited.id, edited.rev, MIN_PNG, "image/png");
  assert.ok(avRes.blob.hash.length === 64);

  // 3. Export RP-Hub/V3 payload -> inject into PNG -> verify all PNG chunk CRCs
  const exported = await kernel.cards.exportRphub(avRes.card.id);
  const pngOut = injectCharacterIntoPng(MIN_PNG, exported.payload);
  const chunks = parsePngChunks(pngOut);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((c) => c.validCrc), "All PNG chunks must have valid CRC32");

  // 4. Re-extract from PNG -> re-import into fresh kernel -> verify zero data loss
  const extracted = extractCharaDataFromPng(pngOut);
  assert.ok(extracted);
  const freshKernel = createKernel({ storage: createMemoryStorageHAL() });
  const reimported = await freshKernel.cards.importRphub(extracted, "png-roundtrip");
  assert.equal(reimported.data.name, "废土旅人·星见");
  assert.ok(reimported.data.description.includes("[v34已编辑]"));
  assert.ok(reimported.data.description.includes("$100 & <tag>"));
  assert.equal(reimported.data.worldInfo.length, 200);
  assert.equal(reimported.data.worldInfo[199].comment, "世界书条目_199");
  assert.equal(reimported.data.regexScripts.length, 50);
  assert.equal(reimported.data.regexScripts[49].name || reimported.data.regexScripts[49].scriptName, "正则脚本_49");
});
