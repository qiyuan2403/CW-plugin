import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { renderUiTemplateString } from "../src/features/ui-template-engine.js";

const root = process.cwd();

test("Guardrail 1: Zero dangling DOM IDs across all bundled src/ modules", () => {
  const body = fs.readFileSync(path.join(root, "src/ui/body.html"), "utf-8");
  const definedIds = new Set([...body.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
  const jsFiles = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js")) jsFiles.push(p);
    }
  })(path.join(root, "src"));

  for (const f of jsFiles) {
    const code = fs.readFileSync(f, "utf-8");
    for (const m of code.matchAll(/\bid=(?:\\?["'])([A-Za-z0-9_-]+)(?:\\?["'])/g)) definedIds.add(m[1]);
    for (const m of code.matchAll(/\.id\s*=\s*["']([A-Za-z0-9_-]+)["']/g)) definedIds.add(m[1]);
  }
  const missing = [];
  for (const f of jsFiles) {
    const rel = path.relative(root, f);
    const code = fs.readFileSync(f, "utf-8");
    for (const pat of [
      /getElementById\(\s*["']([A-Za-z0-9_-]+)["']\s*\)/g,
      /(?:^|[^\w$])\$\(\s*["']#?([A-Za-z0-9_-]+)["']\s*\)/g,
      /querySelector\(\s*["']#([A-Za-z0-9_-]+)["']\s*\)/g,
    ]) {
      for (const m of code.matchAll(pat)) {
        if (!definedIds.has(m[1])) missing.push(`#${m[1]} (${rel})`);
      }
    }
  }
  assert.deepEqual([...new Set(missing)].sort(), []);
});

test("Guardrail 2: Plugin host ctx.registerHook and secret vault delete() contract", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  kernel.vault.set("apiKey", "sk-test-123");
  assert.equal(kernel.vault.has("apiKey"), true);
  kernel.vault.delete("apiKey");
  assert.equal(kernel.vault.has("apiKey"), false);

  const host = createPluginHost(kernel);
  host.register("hook.test", (ctx) => {
    ctx.registerHook("before-export", (payload) => ({ ...payload, tagged: true }));
  });
  await host.activate("hook.test");
  const res = await kernel.events.runHooks("before-export", { ok: 1 });
  assert.equal(res.tagged, true);
  await host.deactivate("hook.test");
  const after = await kernel.events.runHooks("before-export", { ok: 1 });
  assert.equal(after.tagged, undefined);
});

test("Guardrail 3: UI template engine HTML-escapes {{var}} against XSS", () => {
  const out = renderUiTemplateString("<div>{{name}}</div>", { name: '<img src=x onerror="alert(1)">' });
  assert.ok(!out.includes("<img"), "raw HTML tag must be escaped");
  assert.ok(out.includes("&lt;img"));
});

test("Guardrail 4: Zero blobs_cache Array.from bloat writes in src/", () => {
  const hits = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js")) {
        const txt = fs.readFileSync(p, "utf-8");
        if (/kv\.set\(\s*["']blobs_cache["']/.test(txt)) hits.push(path.relative(root, p));
      }
    }
  })(path.join(root, "src"));
  assert.deepEqual(hits, []);
});

test("Guardrail 5: Sandboxed plugin executes via capability proxy and cleans up cleanly", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  await kernel.cards.create({ name: "SandboxCard" }, "test");
  host.registerSandboxed("sandbox.test", `
    const metas = await cw.cards.listMeta();
    await cw.kv.set("count", metas.length);
  `);
  await host.activate("sandbox.test");
  const saved = await kernel.kv.get("plugin:sandbox.test", "count");
  assert.equal(saved, 1);
  assert.equal(host.list().find((p) => p.id === "sandbox.test")?.sandboxed, true);
  host.deactivate("sandbox.test");
  assert.equal(host.status("sandbox.test")?.active, false);
});

test("Guardrail 6: Zero duplicate data-action handlers across src/ modules", () => {
  const byAct = new Map();
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js")) {
        const rel = path.relative(root, p);
        const txt = fs.readFileSync(p, "utf-8");
        for (const m of txt.matchAll(/\bact\s*===\s*["']([^"']+)["']/g)) {
          if (!byAct.has(m[1])) byAct.set(m[1], new Set());
          byAct.get(m[1]).add(rel);
        }
      }
    }
  })(path.join(root, "src"));
  const dups = [...byAct.entries()].filter(([, files]) => files.size > 1).map(([a, files]) => `${a}: ${[...files].join(", ")}`);
  assert.deepEqual(dups, []);
});

test("Guardrail 7: Zero emojis across all UI/src/plugin files and build keeps plugins external", () => {
  const targets = [];
  const walk = (dir, pred) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, pred);
      else if (pred(ent.name)) targets.push(p);
    }
  };
  walk(path.join(root, "src"), (n) => n.endsWith(".js"));
  walk(path.join(root, "src/ui"), (n) => !n.endsWith(".js"));
  walk(path.join(root, "CW-plugin/src"), (n) => n.endsWith(".js"));
  if (fs.existsSync(path.join(root, "CW-plugin"))) {
    for (const ent of fs.readdirSync(path.join(root, "CW-plugin"), { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith("-plugin.js")) targets.push(path.join(root, "CW-plugin", ent.name));
    }
  }
  const emojiRe = /\p{Extended_Pictographic}|[\u26A1\u270E\u2728]/gu;
  const hits = [];
  for (const f of [...new Set(targets)]) {
    const rel = path.relative(root, f);
    let txt = fs.readFileSync(f, "utf-8");
    if (rel === "src/kernel/card-verifier.js") {
      txt = txt.replace(/const VERIFY_EMOJI_RE\s*=\s*[^\n]+/g, "");
    }
    const found = txt.match(emojiRe);
    if (found?.length) hits.push(`${rel}: ${[...new Set(found)].join(" ")}`);
  }
  assert.deepEqual(hits, [], `Unexpected emojis/pictographs found: ${hits.join("; ")}`);
  const buildScript = fs.readFileSync(path.join(root, "scripts/build-singlefile.mjs"), "utf-8");
  assert.ok(!buildScript.includes("pi-harness-plugin.js"), "core single-file build must not embed external plugins");
});
