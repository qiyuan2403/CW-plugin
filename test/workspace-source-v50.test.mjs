import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { parseMarkdownSkill } from "../src/kernel/workspace-ns.js";

test("v50: kernel.rphubSource uses jsDelivr HEAD probe (no GitHub 403), syncs & searches locally", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (url.includes("cdn.jsdelivr.net") && init?.method === "HEAD") {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"etag-rph-189"', "last-modified": "Tue, 01 Dec 2026 00:00:00 GMT", "content-length": "255000" }),
        };
      }
      if (url.includes("cdn.jsdelivr.net")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"etag-rph-189"' }),
          async text() {
            return "<!-- RP-Hub v1.8.9 -->\nfunction exportWorldbookPosition(pos) { return pos === 'at_depth' ? 4 : 0; }\nconst WORLD_INFO_PROMPT_RULES = '必须包含常驻样式规范';";
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const probe = await kernel.rphubSource.probeUpdate();
    assert.equal(probe.via, "jsdelivr");
    assert.equal(probe.hasUpdate, true);

    const synced = await kernel.rphubSource.sync();
    assert.equal(synced.ok, true);
    assert.equal(synced.version, "1.8.9");
    assert.ok(synced.chunkCount >= 2);

    const probeAfter = await kernel.rphubSource.probeUpdate();
    assert.equal(probeAfter.hasUpdate, false);

    const hit = await kernel.rphubSource.search("exportWorldbookPosition at_depth");
    assert.equal(hit.ok, true);
    assert.ok(hit.hits.length >= 1);

    const imp = await kernel.rphubSource.importLocal("custom-rphub.js", "function customRenderCard() { return 'ok'; }");
    assert.equal(imp.ok, true);
    const hit2 = await kernel.rphubSource.search("customRenderCard");
    assert.ok(hit2.hits.some((h) => h.file === "custom-rphub.js"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("v50: kernel.workspaces & progressive-disclosure skills (getCatalog + on-demand load)", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });

  const ns = await kernel.workspaces.create("废土世界观");
  assert.equal(ns.name, "废土世界观");
  await kernel.workspaces.addRef(ns.id, { name: "设定大纲.md", kind: "text", content: "黑曜塔位于旧城北侧，守夜人手持信号灯。" });
  const refSearch = await kernel.workspaces.searchRefs("守夜人");
  assert.equal(refSearch.totalHits, 1);
  assert.ok(refSearch.hits[0].snippet.includes("信号灯"));

  const md = `---
name: opening-rhythm
description: 编写或修改开场白互动节奏时使用
---
- 严禁替 {{user}} 决定动作与心理`;
  const parsed = parseMarkdownSkill(md);
  assert.equal(parsed.name, "opening-rhythm");

  const saved = await kernel.skills.importMarkdown(md);
  const catalog = await kernel.skills.getCatalog();
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].name, "opening-rhythm");
  assert.equal(catalog[0].content, undefined, "Layer 1 catalog must NOT leak full body content");

  const loaded = await kernel.skills.load("opening-rhythm");
  assert.ok(loaded && loaded.content.includes("严禁替 {{user}}"));

  await kernel.skills.toggle(saved.id, false);
  assert.equal((await kernel.skills.getCatalog()).length, 0);
  assert.equal(await kernel.skills.load("opening-rhythm"), null);
});

test("v50: Pi Agent progressive-disclosure load_skill tool, sidebar & full-screen settings UI", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  await kernel.rphubSource.importLocal("rphub.js", "const RPHUB_RULE = 'test_token_v50';");
  await kernel.workspaces.addRef(null, { name: "note.txt", kind: "text", content: "参考词_alpha" });
  await kernel.skills.upsert({ name: "card-polish", description: "润色设定时触发", content: "规则正文" });

  const host = createPluginHost(kernel);
  await host.registerSandboxed("test.sandbox.v50", `
    const s1 = await cw.rphubSource.search("test_token_v50");
    const s2 = await cw.workspaces.searchRefs("参考词_alpha");
    const s3 = await cw.skills.getCatalog();
    const s4 = await cw.skills.load("card-polish");
    await cw.kv.set("v50", { rph: s1.hits.length, refs: s2.totalHits, cat: s3.length, loaded: !!s4?.content });
  `);
  await host.activate("test.sandbox.v50");
  const out = await kernel.kv.get("plugin:test.sandbox.v50", "v50");
  assert.deepEqual(out, { rph: 1, refs: 1, cat: 1, loaded: true });

  const piCode = fs.readFileSync(new URL("../CW-plugin/pi-harness-plugin.js", import.meta.url), "utf8");
  assert.doesNotThrow(() => new Function(piCode));
  assert.ok(piCode.includes("load_skill"), "must expose progressive-disclosure load_skill tool");
  assert.ok(piCode.includes("<available_skills>"), "must inject lightweight catalog only");
  assert.ok(!piCode.includes("data-pi-stage-toggle"), "must not have Mojan-style stage checkboxes");
  assert.ok(!piCode.includes("pi-plugin-launch-btn"), "must not inject duplicate >_ Pi button in core header");
});
