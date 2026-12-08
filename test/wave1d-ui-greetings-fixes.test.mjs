import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { signal } from "../src/runtime/signal.js";
import {
  createWorkshopStore,
  getGreetingText,
  addAlternateGreeting,
  promoteGreetingToPrimary,
  deleteAlternateGreeting,
} from "../src/ui/workshop-store.js";
import { createImeCompositionGuard } from "../src/ui/signal-renderer.js";
import { buildGreetingPreviewHtml } from "../src/features/worldbook-regex-ai.js";
import { renderInlineDiffHtml } from "../src/features/field-enhance-preview.js";
import { buildSingleWorldbookExport } from "../src/features/worldbook-tools.js";
import { buildRphubImportPlayPayload } from "../src/features/settings-providers-ui.js";
import {
  buildNaiGenerateRequest,
  executeNaiGeneration,
  mountNaiImageDriver,
  NAI_CONFIG_DOM_FIELDS,
} from "../src/features/nai-image-driver.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("Wave1D-1: Multi-greeting add/edit/promote/delete, greeting preview (0 uiTemplates + macros + display regex), and inline diff highlight", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const aiConfigSignal = signal({ baseUrl: "", model: "gpt-4o-mini", models: [], slots: {}, stream: true });
  const store = createWorkshopStore({ kernel, aiConfigSignal });
  await store.refreshList();

  // Seed primary greeting
  await store.mutateActiveCard([{ type: "field", field: "name", value: "沈璃" }, { type: "field", field: "first_mes", value: "雨夜，{{char}}看向{{user}}。" }], { reason: "seed" });

  // Add branch #2 and #3
  let cur = store.activeCard.peek();
  const added1 = addAlternateGreeting(cur.data, "晴空下，{{char}}对{{user}}微笑。[状态:平静]");
  cur = await store.mutateActiveCard([{ type: "field", field: "alternate_greetings", value: added1.alternate_greetings }], { reason: "add-g2" });
  assert.equal(added1.nextIdx, 1);
  assert.equal(getGreetingText(cur.data, 0), "雨夜，{{char}}看向{{user}}。");
  assert.equal(getGreetingText(cur.data, 1), "晴空下，{{char}}对{{user}}微笑。[状态:平静]");

  const added2 = addAlternateGreeting(cur.data, "第三分支开场白");
  cur = await store.mutateActiveCard([{ type: "field", field: "alternate_greetings", value: added2.alternate_greetings }], { reason: "add-g3" });
  assert.equal(cur.data.alternate_greetings.length, 2);

  // Promote branch #2 (idx=1) to #1 primary
  const promoted = promoteGreetingToPrimary(cur.data, 1);
  cur = await store.mutateActiveCard([
    { type: "field", field: "first_mes", value: promoted.first_mes },
    { type: "field", field: "alternate_greetings", value: promoted.alternate_greetings },
  ], { reason: "promote-g2" });
  assert.equal(cur.data.first_mes, "晴空下，{{char}}对{{user}}微笑。[状态:平静]");
  assert.equal(cur.data.alternate_greetings[0], "雨夜，{{char}}看向{{user}}。");

  // Delete branch #3 (idx=2)
  const deleted = deleteAlternateGreeting(cur.data, 2);
  cur = await store.mutateActiveCard([{ type: "field", field: "alternate_greetings", value: deleted.alternate_greetings }], { reason: "del-g3" });
  assert.deepEqual(cur.data.alternate_greetings, ["雨夜，{{char}}看向{{user}}。"]);
  assert.equal(deleted.nextIdx, 1);

  // Greeting preview works with 0 uiTemplates, applies {{char}}/{{user}} macros & active display regexes (skipping promptOnly & disabled)
  const cardForPreview = {
    data: {
      name: "沈璃",
      first_mes: "主开场：{{char}}看着{{user}}。[状态:晴朗]",
      alternate_greetings: ["分支二：{{user}}推开门，{{char}}抬头。"],
      uiTemplates: [],
      regexScripts: [
        { scriptName: "状态渲染", findRegex: "/\\[状态:([^\\]]+)\\]/g", replaceString: "<span class=\"st\">$1</span>", disabled: false, promptOnly: false },
        { scriptName: "仅提示词不渲染", findRegex: "/晴朗/g", replaceString: "PROMPT_ONLY_LEAK", disabled: false, promptOnly: true },
        { scriptName: "已停用", findRegex: "/沈璃/g", replaceString: "DISABLED_LEAK", disabled: true, promptOnly: false },
      ],
    },
  };
  const htmlPrimary = buildGreetingPreviewHtml(cardForPreview, 0, { userName: "阿明" });
  assert.ok(htmlPrimary.includes("沈璃看着阿明"), "macros should be resolved");
  assert.ok(htmlPrimary.includes('<span class="st">晴朗</span>'), "active display regex should render");
  assert.ok(!htmlPrimary.includes("PROMPT_ONLY_LEAK"), "promptOnly regex must not run in display preview");
  assert.ok(!htmlPrimary.includes("DISABLED_LEAK"), "disabled regex must not run in display preview");

  const htmlBranch2 = buildGreetingPreviewHtml(cardForPreview, 1, { userName: "阿明" });
  assert.ok(htmlBranch2.includes("阿明推开门，沈璃抬头。"), "branch #2 preview should resolve macros");

  // Inline diff highlight produces <del> and <ins>
  const diffRes = renderInlineDiffHtml("她微微一笑，说道：你好。", "她冷冷一哼，说道：站住。");
  assert.ok(diffRes.html.includes("<del>") && diffRes.html.includes("<ins>"));
  assert.ok(diffRes.added > 0 && diffRes.removed > 0);
});

test("Wave1D-2: Single worldbook export preserves all 7 RP-Hub positions without NaN/null, plus 1024px split-pane alignment", () => {
  const sevenPositions = [
    ["system_top", "system_top"],
    ["global_note", "global_note"],
    ["0", "before_char"],
    ["1", "after_char"],
    ["4", "at_depth"],
    ["user_top", "user_top"],
    ["assistant_top", "assistant_top"],
  ];
  for (const [inputPos, expectedPos] of sevenPositions) {
    const exported = buildSingleWorldbookExport({
      comment: `pos_${inputPos}`,
      keys: ["密钥"],
      content: "测试内容",
      position: inputPos,
      order: 50,
    });
    assert.equal(exported.position, expectedPos, `position ${inputPos} should export as ${expectedPos}`);
    assert.ok(!Number.isNaN(exported.position) && exported.position !== null);
  }

  // Verify split-pane #wi-sp-pos has all 7 position options and CSS/JS share 1024px breakpoint
  const srCode = fs.readFileSync(path.join(root, "src/ui/signal-renderer.js"), "utf8");
  for (const posVal of ["system_top", "global_note", "0", "1", "4", "user_top", "assistant_top"]) {
    assert.ok(
      srCode.includes(`id="wi-sp-pos"`) && srCode.includes(`value="${posVal}"`),
      `split-pane #wi-sp-pos must include position option ${posVal}`
    );
  }
  assert.match(srCode, /window\.innerWidth\s*>=\s*1024/, "JS split-pane breakpoint must be 1024px");
  assert.match(srCode, /setT\("rx-e-idx",\s*`#\$\{idx \+ 1\}`\)/, "openRxEditor must update #rx-e-idx badge");

  const css = fs.readFileSync(path.join(root, "src/ui/styles.css"), "utf8");
  assert.match(css, /@media\s*\(min-width:\s*1024px\)\s*\{[\s\S]*?\.wi-detail\s*\{/, "CSS .wi-detail split-pane rule must be inside min-width: 1024px");
  assert.doesNotMatch(css, /@media\s*\(min-width:\s*768px\)\s*\{[^}]*\.wi-detail\s*\{/, "CSS .wi-detail must NOT be enabled at 768px");
});

test("Wave1D-3: WORKSHOP_IMPORT_AND_PLAY payload includes real base64 avatar DataURL when card has an avatar", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const created = await kernel.cards.create({ name: "带头像角色", first_mes: "你好" });

  // Without avatar -> avatar: null
  const noAvatarPayload = await buildRphubImportPlayPayload(kernel, created);
  assert.equal(noAvatarPayload.type, "WORKSHOP_IMPORT_AND_PLAY");
  assert.equal(noAvatarPayload.avatar, null);

  // With avatar -> data:image/png;base64,...
  const { card: withAvatar } = await kernel.cards.setAvatar(created.id, created.rev, pngBytes, "image/png");
  const payload = await buildRphubImportPlayPayload(kernel, withAvatar);
  assert.equal(payload.type, "WORKSHOP_IMPORT_AND_PLAY");
  assert.equal(payload.card.data.name, "带头像角色");
  assert.equal(payload.avatar, `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`);
});

test("Wave1D-4: NAI driver STA1N /api/jobs polling, std.loliyc.com POST Token auth, x-error rejection & KV persistence", async () => {
  const sampleParams = {
    model: "nai-diffusion-4-5-full",
    prompt: "1girl, silver hair, moonlit night",
    negativePrompt: "lowres",
    size: "竖图",
    steps: 28,
    scale: 6,
    cfg: 0,
    sampler: "k_dpmpp_2m_sde",
    noise_schedule: "karras",
    artist: "",
    seed: "123456",
    nocache: 0,
  };

  // 1a) STA1N request uses POST /api/jobs + Bearer auth (zero token in URL)
  const sta1nReq = buildNaiGenerateRequest("STA1N-secret-key-999", sampleParams);
  assert.equal(sta1nReq.kind, "sta1n-job");
  assert.equal(sta1nReq.init.method, "POST");
  assert.equal(sta1nReq.url, "https://nai.sta1n.cn/api/jobs");
  assert.ok(!sta1nReq.url.includes("STA1N-secret-key-999") && !sta1nReq.url.includes("token="));
  assert.equal(sta1nReq.init.headers.Authorization, "Bearer STA1N-secret-key-999");
  const sta1nBody = JSON.parse(sta1nReq.init.body);
  assert.equal(sta1nBody.tag, "1girl, silver hair, moonlit night");
  assert.equal(sta1nBody.seed, "123456");
  assert.equal(sta1nBody.token, undefined);

  // 1b) STA1N async job polling lifecycle: POST /api/jobs -> GET /api/jobs/:id (queued -> done) -> GET imageUrl
  const pngMagic = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7]);
  const calls = [];
  const statuses = [];
  let pollCount = 0;
  const sta1nRes = await executeNaiGeneration({
    token: "STA1N-secret-key-999",
    params: sampleParams,
    _pollMs: 0,
    onStatus: (s) => statuses.push(s),
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method || "GET", headers: init.headers || {} });
      assert.ok(!String(url).includes("STA1N-secret-key-999") && !String(url).includes("token="), "never leak token in URL");
      if (url === "https://nai.sta1n.cn/api/jobs" && init.method === "POST") {
        return { ok: true, status: 200, json: async () => ({ id: "job_42", status: "queued", queuePosition: 3 }) };
      }
      if (url === "https://nai.sta1n.cn/api/jobs/job_42") {
        pollCount++;
        return {
          ok: true,
          status: 200,
          json: async () => (pollCount === 1
            ? { id: "job_42", status: "running", generationProgress: { percent: 65 } }
            : { id: "job_42", status: "done", imageUrl: "/api/jobs/job_42/content" }),
        };
      }
      if (url === "https://nai.sta1n.cn/api/jobs/job_42/content") {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png" }),
          arrayBuffer: async () => pngMagic.buffer.slice(0),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.deepEqual(sta1nRes.bytes, pngMagic);
  assert.equal(sta1nRes.mime, "image/png");
  assert.equal(calls.length, 4);
  assert.equal(calls[1].headers.Authorization, "Bearer STA1N-secret-key-999");
  assert.ok(statuses.some((s) => s.includes("排队中 · 第 3 个")));
  assert.ok(statuses.some((s) => s.includes("生成中 65%")));

  // 2a) std.loliyc.com request uses POST /generate with Token header + JSON body token (zero token in URL)
  const stdReq = buildNaiGenerateRequest("std-token-abc", sampleParams);
  assert.equal(stdReq.kind, "std-post");
  assert.equal(stdReq.init.method, "POST");
  assert.equal(stdReq.url, "https://std.loliyc.com/generate");
  assert.ok(!stdReq.url.includes("std-token-abc") && !stdReq.url.includes("token="));
  assert.equal(stdReq.init.headers.Token, "std-token-abc");
  assert.equal(JSON.parse(stdReq.init.body).token, "std-token-abc");

  const stdRes = await executeNaiGeneration({
    token: "std-token-abc",
    params: sampleParams,
    fetchImpl: async (url, init = {}) => {
      assert.equal(url, "https://std.loliyc.com/generate");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Token, "std-token-abc");
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png" }),
        arrayBuffer: async () => pngMagic.buffer.slice(0),
      };
    },
  });
  assert.deepEqual(stdRes.bytes, pngMagic);

  // 2b) x-error: 1 SVG error response & JSON error payload must be rejected cleanly (never saved as avatar)
  await assert.rejects(
    () => executeNaiGeneration({
      token: "std-token-abc",
      params: sampleParams,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/svg+xml", "x-error": "1" }),
        text: async () => "<svg><text>生成失败 not found.</text></svg>",
      }),
    }),
    /服务端报错/
  );
  await assert.rejects(
    () => executeNaiGeneration({
      token: "std-token-abc",
      params: sampleParams,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ status: "failed", data: "insufficient quota" }),
      }),
    }),
    /insufficient quota/
  );

  // Explicit {prompt} template falls back to GET while still keeping token in Authorization header
  const customReq = buildNaiGenerateRequest("STA1N-secret-key-999", { prompt: "cat ears" }, "https://proxy.example/img?p={prompt}");
  assert.equal(customReq.init.method, "GET");
  assert.equal(customReq.url, "https://proxy.example/img?p=cat%20ears");
  assert.equal(customReq.init.headers.Authorization, "Bearer STA1N-secret-key-999");

  // 3) KV persistence on change and restore on init
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const prevDoc = globalThis.document;
  const elements = new Map();
  for (const [id, , defVal] of NAI_CONFIG_DOM_FIELDS) {
    const listeners = {};
    elements.set(id, {
      id,
      value: defVal,
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      dispatchChange() { (listeners.change || []).forEach((fn) => fn({ target: this })); },
    });
  }
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
  };
  try {
    const uiStub = { getActiveCard: () => null, setActiveCard: () => {}, toast: () => {} };
    mountNaiImageDriver({ kernel, ui: uiStub, naiCache: null, store: null });

    elements.get("s-nai-model").value = "nai-diffusion-5-full";
    elements.get("s-nai-steps").value = "24";
    elements.get("s-nai-scale").value = "5.5";
    elements.get("s-nai-sampler").value = "k_euler_ancestral";
    elements.get("s-nai-neg").value = "bad anatomy";
    elements.get("s-nai-seed").value = "777888";
    elements.get("s-nai-model").dispatchChange();
    await new Promise((r) => setTimeout(r, 15));

    const saved = await kernel.kv.get("nai", "config");
    assert.equal(saved.model, "nai-diffusion-5-full");
    assert.equal(saved.steps, "24");
    assert.equal(saved.scale, "5.5");
    assert.equal(saved.sampler, "k_euler_ancestral");
    assert.equal(saved.neg, "bad anatomy");
    assert.equal(saved.seed, "777888");

    // Reset DOM values, re-mount driver -> must restore from KV!
    elements.get("s-nai-model").value = "nai-diffusion-4-5-full";
    elements.get("s-nai-steps").value = "28";
    elements.get("s-nai-seed").value = "";
    mountNaiImageDriver({ kernel, ui: uiStub, naiCache: null, store: null });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(elements.get("s-nai-model").value, "nai-diffusion-5-full");
    assert.equal(elements.get("s-nai-steps").value, "24");
    assert.equal(elements.get("s-nai-seed").value, "777888");
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("Wave1D-5: IME composition guard suppresses premature commit while composing and flushes on compositionend", () => {
  const committed = [];
  const guard = createImeCompositionGuard((target, meta) => {
    committed.push({ id: target.id, value: target.value, fromCompositionEnd: meta.fromCompositionEnd });
  });

  const inputEl = { id: "c-desc", value: "ni" };

  // During active composition (compositionstart -> input with isComposing: true)
  guard.onCompositionStart();
  assert.equal(guard.isComposing(), true);
  assert.equal(guard.onInput({ target: inputEl, isComposing: true }), false);
  inputEl.value = "nihao";
  assert.equal(guard.onInput({ target: inputEl, isComposing: false }), false, "compositionstart state still blocks until compositionend");
  assert.equal(committed.length, 0, "zero premature commits during IME composition");

  // compositionend flushes final Chinese text
  inputEl.value = "你好";
  guard.onCompositionEnd(inputEl);
  assert.equal(guard.isComposing(), false);
  assert.equal(committed.length, 1);
  assert.deepEqual(committed[0], { id: "c-desc", value: "你好", fromCompositionEnd: true });

  // Normal non-IME input works immediately, while standalone isComposing: true is still blocked
  inputEl.value = "你好！";
  assert.equal(guard.onInput({ target: inputEl, isComposing: true }), false);
  assert.equal(committed.length, 1);
  assert.equal(guard.onInput({ target: inputEl, isComposing: false }), true);
  assert.equal(committed.length, 2);
  assert.equal(committed[1].value, "你好！");
});
