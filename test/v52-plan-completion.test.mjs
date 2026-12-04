import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("v52: Pi Agent closes all 3 remaining plan items (inline screenshot + Vision toggle, 0-cost Prompt Stack UI, 3-layer AGENTS.md)", () => {
  const pi = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");

  // Item 1: inline 390px screenshot preview + click toggle + opt-in Vision multimodal handoff (default false)
  assert.match(pi, /visionEnabled:\s*false/, "visionEnabled must default to false for text-only model safety");
  assert.match(pi, /data-pi-toggle-shot=/, "tool card should render clickable screenshot expand/collapse preview");
  assert.match(pi, /type:\s*"image_url"/, "getContextMessagesFromPath should attach image_url when visionEnabled is true");
  assert.match(pi, /data-pi-act="toggle-vision"/, "Pi Settings should expose Vision toggle");

  // Item 2: 0-cost one-click Prompt Stack analyzer panel in Pi Settings
  assert.match(pi, /data-pi-act="run-prompt-stack"/, "Pi Settings should include one-click Prompt Stack button");
  assert.match(pi, /id="pi2-pstack-sample"/, "Pi Settings should include Prompt Stack sample input");
  assert.match(pi, /ctx\.verify\.promptStack\(state\.cardId,\s*sample\)/, "Prompt Stack panel should call local kernel verify.promptStack");

  // Item 3: live 3-layer AGENTS.md loading (global / ns / card) & editing
  assert.match(pi, /ctx\.kv\.get\(`agents_md:ns:\$\{state\.activeNsId\}`\)/, "syncFromKernel must load agents_md:ns:<activeNsId>");
  assert.match(pi, /data-pi-agents-scope="ns"/, "UI must expose namespace AGENTS.md scope tab");
  assert.match(pi, /data-pi-act="agents-toggle-settings"/, "Pi Settings should include collapsible 3-layer AGENTS.md editor");
  assert.match(pi, /agentsNsLen:\s*state\.agentsNs\.length/, "getState should expose agentsNsLen");

  // Route A cleanup verification inside pi-harness-plugin.js
  assert.doesNotMatch(pi, /if\s*\(\s*false\s*\)/, "dead if(false) block should be removed");
  assert.doesNotMatch(pi, /\.pi2-diff-add\s*\{/, "unused .pi2-diff-add CSS should be removed");
  assert.doesNotMatch(pi, /\.pi2-select\s*\{/, "unused .pi2-select CSS should be removed");
});

test("v52: Route A deduplication removes duplicated plugin install blocks in signal-renderer.js", () => {
  const sr = fs.readFileSync(path.join(root, "src/ui/signal-renderer.js"), "utf8");
  const matches = sr.match(/installAndPersistPluginCode\(/g) || [];
  assert.ok(matches.length >= 4, `expected installAndPersistPluginCode definition + 3 callers, got ${matches.length}`);
  const ph = fs.readFileSync(path.join(root, "src/runtime/plugin-host.js"), "utf8");
  const hostChecks = ph.match(/isHostShellPlugin\s*=/g) || [];
  assert.equal(hostChecks.length, 1, "isHostShellPlugin check should exist only once inside plugin-host.js");
});
