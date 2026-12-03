import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { bootWorkshop } from "../src/app.js";
import {
  normalizeModelId,
  stripTierSuffix,
  parseEndpointModelMeta,
  inferModelMetaFromRules,
  buildEndpointModelMetaMap,
  enrichModelsFromRemoteCatalogs,
} from "../src/runtime/model-catalog.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("v53-1: 3-tier model catalog (endpoint L1, built-in rules L2, remote OpenRouter/models.dev L3 + manual lock)", async () => {
  assert.equal(normalizeModelId("anthropic/claude_sonnet_4_5"), "claude-sonnet-4-5");
  assert.equal(stripTierSuffix("anthropic/claude-sonnet-4-5-20250929-thinking"), "claude-sonnet-4-5");

  // L1 endpoint direct extraction
  const ep = parseEndpointModelMeta({
    id: "custom/my-vlm",
    context_length: 65536,
    max_output_tokens: 16384,
    modalities: ["text", "image"],
    supports_reasoning: true,
  });
  assert.equal(ep.contextWindow, 65536);
  assert.equal(ep.maxTokens, 16384);
  assert.equal(ep.vision, true);
  assert.equal(ep.reasoning, true);
  assert.equal(ep.source, "endpoint");

  // L2 built-in family rules
  const claude = inferModelMetaFromRules("claude-sonnet-4-5-20250929");
  assert.equal(claude.contextWindow, 200000);
  assert.equal(claude.maxTokens, 64000);
  assert.equal(claude.vision, true);
  assert.equal(claude.reasoning, true);

  const ds = inferModelMetaFromRules("deepseek-r1");
  assert.equal(ds.contextWindow, 131072);
  assert.equal(ds.reasoning, true);
  assert.equal(ds.vision, false);

  // L1+L2 map preserves manual overrides
  const map = buildEndpointModelMetaMap(
    [{ id: "gpt-4o", context_length: 128000 }, { id: "my-locked-model", context_length: 32000 }],
    { "my-locked-model": { id: "my-locked-model", contextWindow: 99999, maxTokens: 4096, vision: true, reasoning: false, source: "manual" } },
  );
  assert.equal(map["my-locked-model"].contextWindow, 99999);
  assert.equal(map["my-locked-model"].source, "manual");
  assert.equal(map["gpt-4o"].contextWindow, 128000);

  // L3 remote enrichment: OpenRouter first, models.dev only for unmatched, manual untouched
  const fetchedUrls = [];
  const mockFetch = async (url) => {
    fetchedUrls.push(url);
    if (url.includes("openrouter.ai")) {
      return {
        ok: true,
        async json() {
          return {
            data: [{
              id: "acme/nova-pro",
              top_provider: { context_length: 300000, max_completion_tokens: 32000 },
              architecture: { input_modalities: ["text", "image"] },
              supported_parameters: ["reasoning"],
            }],
          };
        },
      };
    }
    if (url.includes("models.dev")) {
      return {
        ok: true,
        async json() {
          return {
            fooProvider: {
              models: {
                "beta-coder": { id: "beta-coder", limit: { context: 256000, output: 16384 }, modalities: { input: ["text"] }, reasoning: true },
              },
            },
          };
        },
      };
    }
    return { ok: false };
  };

  const res = await enrichModelsFromRemoteCatalogs(["nova-pro", "beta-coder", "my-locked-model"], {
    fetchFn: mockFetch,
    existingMeta: map,
  });
  assert.equal(res.matched, 2);
  assert.deepEqual(res.sources, ["openrouter", "models.dev"]);
  assert.equal(res.meta["nova-pro"].contextWindow, 300000);
  assert.equal(res.meta["nova-pro"].vision, true);
  assert.equal(res.meta["beta-coder"].contextWindow, 256000);
  assert.equal(res.meta["beta-coder"].source, "models.dev");
  assert.equal(res.meta["my-locked-model"].contextWindow, 99999);
  assert.equal(fetchedUrls.length, 2);
});

test("v53-2: Host kernel.ai exposes sanitized config/meta/setModel without leaking apiKey + workspace relation/grants", async () => {
  const { kernel, aiConfigSignal } = await bootWorkshop({ storage: createMemoryStorageHAL() });
  kernel.vault.set("apiKey", "sk-super-secret-xyz");

  const cfg = await kernel.ai.getConfig();
  assert.equal(cfg.apiKey, undefined, "kernel.ai.getConfig must never expose apiKey");
  assert.equal(JSON.stringify(cfg).includes("sk-super-secret"), false);

  await kernel.ai.setModel("gemini-2.5-pro");
  assert.equal(aiConfigSignal.peek().model, "gemini-2.5-pro");
  const meta = await kernel.ai.getModelMeta();
  assert.equal(meta.contextWindow, 1048576);
  assert.equal(meta.vision, true);
  assert.equal(meta.reasoning, true);

  const manual = await kernel.ai.setModelMeta("gemini-2.5-pro", { contextWindow: 512000, maxTokens: 16384, vision: false });
  assert.equal(manual.contextWindow, 512000);
  assert.equal(manual.maxTokens, 16384);
  assert.equal(manual.vision, false);
  assert.equal(manual.source, "manual");

  // Workspace relation binding, doc update, and persistent globalGrants
  const proj = await kernel.workspaces.create("废土世界观");
  await kernel.workspaces.rename(proj.id, "废土与星");
  await kernel.workspaces.bindCard(proj.id, "card_1");
  await kernel.workspaces.bindCard(proj.id, "card_1"); // idempotent
  const ref = await kernel.workspaces.addRef(proj.id, { name: "规则大纲.md", content: "v1" });
  const updatedRef = await kernel.workspaces.updateRef(proj.id, ref.id, { content: "v2 完整规则" });
  assert.equal(updatedRef.content, "v2 完整规则");

  assert.deepEqual(await kernel.workspaces.getGrants(proj.id), { read: false, write: false });
  await kernel.workspaces.setGrant(proj.id, "read", true);
  assert.deepEqual(await kernel.workspaces.getGrants(proj.id), { read: true, write: false });
  const listed = (await kernel.workspaces.list()).find((x) => x.id === proj.id);
  assert.equal(listed.name, "废土与星");
  assert.deepEqual(listed.cardIds, ["card_1"]);
  assert.deepEqual(listed.globalGrants, { read: true, write: false });
});

test("v53-3: Pi Agent live runtime — legacy migration, independent sessions vs fork, minimal prompt, project silent R/W, global grant gate & /model", async () => {
  const storage = createMemoryStorageHAL();
  const { kernel, plugins } = await bootWorkshop({ storage });
  const cardA = await kernel.cards.create({ name: "星尘少女", description: "废土旅人" }, "test");
  const cardB = await kernel.cards.create({ name: "参考范本", description: "高分规则卡" }, "test");

  // Seed legacy pi_tree_v2 with 2 top-level branches (simulating old /clear pollution)
  await kernel.kv.set("plugin:pi-harness", `pi_tree_v2:${cardA.id}`, {
    rootId: "n_root",
    activeId: "n_b2",
    nodes: {
      n_root: { id: "n_root", parentId: null, role: "system", label: "main", createdAt: 100, text: "root" },
      n_b1: { id: "n_b1", parentId: "n_root", role: "user", createdAt: 200, text: "第一段历史对话" },
      n_b1_r: { id: "n_b1_r", parentId: "n_b1", role: "assistant", createdAt: 210, text: "第一段回复" },
      n_b2: { id: "n_b2", parentId: "n_root", role: "user", createdAt: 300, text: "第二段历史对话" },
    },
  });

  // Minimal global window/document stubs for Node activation of CW-plugin/pi-harness-plugin.js
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = { CWPluginHost: plugins, innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    head: { appendChild() {} },
    body: { classList: { toggle() {} }, appendChild() {} },
    getElementById: () => null,
    querySelector: () => null,
    createElement: () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, removeEventListener() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [] }),
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const code = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(code)();
    const pi = await plugins.activate("pi-harness");
    // Wait for initial boot Promise.all(syncFromKernel) to settle
    await new Promise((r) => setTimeout(r, 30));

    // 1. Legacy migration split the 2 top-level branches into 2 independent sessions, preserving legacy key
    const st0 = pi.getState();
    assert.equal(st0.sessionCount, 2, "2 top-level branches in legacy pi_tree_v2 must migrate into 2 independent sessions");
    const legacyStillThere = await kernel.kv.get("plugin:pi-harness", `pi_tree_v2:${cardA.id}`);
    assert.ok(legacyStillThere?.rootId, "legacy pi_tree_v2 key must remain untouched for rollback safety");

    // 2. /new creates a brand new independent session; /fork branches inside active session without adding a session
    await pi.handleSlashCommand("/new 废土数值设计");
    const stAfterNew = pi.getState();
    assert.equal(stAfterNew.sessionCount, 3, "/new must create a new independent session");
    assert.equal(stAfterNew.branchCount, 1);

    await pi.handleSlashCommand("/help");
    await pi.handleSlashCommand("/fork 方案B");
    const stAfterFork = pi.getState();
    assert.equal(stAfterFork.sessionCount, 3, "/fork must NOT create a new session");
    assert.equal(stAfterFork.branchCount, 2, "/fork must branch inside the active session");

    // 3. Unassigned session can be assigned to a named project
    const proj = await kernel.workspaces.create("废土项目");
    const unSess = await pi.createSession({ title: "灵感草稿", projectId: null, cardId: null });
    assert.equal(unSess.projectId, null);
    await pi.assignSessionProject(unSess.id, proj.id);
    const updatedSess = pi.getState().sessions.find((x) => x.id === unSess.id);
    assert.equal(updatedSess.projectId, proj.id);

    // 4. Minimal default system prompt (no bloated RP-Hub style essay hardcoded)
    const sysPrompt = pi.buildSystemPrompt();
    assert.ok(sysPrompt.length < 360, `minimal default system prompt should be concise, got ${sysPrompt.length} chars`);
    assert.ok(!sysPrompt.includes("琥珀色"), "hardcoded RP-Hub style essay must be removed from default system prompt");

    // 5. Project-scoped silent doc R/W
    const wDoc = await pi.tools.write_project_doc({ name: "世界观大纲.md", content: "辐射区规则 v1" });
    assert.equal(wDoc.ok, true);
    const rDoc = await pi.tools.read_project_doc({ name: "世界观大纲.md" });
    assert.equal(rDoc.ok, true);
    assert.equal(rDoc.content, "辐射区规则 v1");
    const lDoc = await pi.tools.list_project_docs();
    assert.equal(lDoc.ok, true);
    assert.equal(lDoc.docs.length, 1);

    // 6. Global persistent approval gate (read & write separated)
    const blockedRead = await pi.tools.read_global_resource({ target: "card", cardId: cardB.id });
    assert.equal(blockedRead.ok, false);
    assert.equal(blockedRead.needsGrant, "read");
    assert.equal(pi.getState().pendingGlobalGrant?.scope, "read");

    await kernel.workspaces.setGrant(proj.id, "read", true);
    // Sync activeNsId to proj.id
    await pi.handleSlashCommand("/model claude-sonnet-4-5-20250929");
    assert.equal(pi.getState().activeModel, "claude-sonnet-4-5-20250929");
    assert.equal(pi.getState().contextWindow, 200000);

    // Grant read on activeNsId (default or proj) and verify read works while write stays blocked
    const activeNsId = pi.getState().activeNsId;
    await kernel.workspaces.setGrant(activeNsId, "read", true);
    const allowedRead = await pi.tools.read_global_resource({ target: "card", cardId: cardB.id });
    assert.equal(allowedRead.ok, true);
    assert.equal(allowedRead.name, "参考范本");

    const blockedWrite = await pi.tools.write_global_resource({ target: "global_agents", content: "全局写作偏好" });
    assert.equal(blockedWrite.ok, false);
    assert.equal(blockedWrite.needsGrant, "write");

    await kernel.workspaces.setGrant(activeNsId, "write", true);
    const allowedWrite = await pi.tools.write_global_resource({ target: "global_agents", content: "全局写作偏好" });
    assert.equal(allowedWrite.ok, true);
    assert.equal(await kernel.kv.get("plugin:pi-harness", "agents_md:global"), "全局写作偏好");
  } finally {
    plugins.deactivate("pi-harness");
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});
