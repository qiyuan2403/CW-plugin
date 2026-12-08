import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  encodePng,
  parsePngChunks,
  encodeTextChunk,
  encodeITxtChunk,
  decodeTextChunk,
  findTextChunks,
  inflateZlibSync,
} from "../src/storage/png-chunks.js";
import {
  extractCharaDataFromPng,
  injectCharaDataIntoPng,
  encodeCharaJsonToBase64,
  ensurePngBytes,
  isPngBytes,
} from "../src/storage/png-chara.js";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createEventBus } from "../src/kernel/event-bus.js";
import { applyDiffsToCharacter } from "../src/kernel/patch-engine.js";
import { createOpenAiDriver } from "../src/runtime/ai-driver.js";

function makeMinimalPng(extraChunks = []) {
  const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  return encodePng([
    { type: "IHDR", data: ihdr },
    ...extraChunks,
    { type: "IEND", data: new Uint8Array() },
  ]);
}

function makeZTxtChunk(keyword, latin1Text, deflateOpts = {}) {
  const kw = Uint8Array.from(keyword, (c) => c.charCodeAt(0) & 0xff);
  const raw = Uint8Array.from(latin1Text, (c) => c.charCodeAt(0) & 0xff);
  const compressed = new Uint8Array(zlib.deflateSync(raw, deflateOpts));
  const out = new Uint8Array(kw.length + 2 + compressed.length);
  out.set(kw, 0);
  out[kw.length] = 0;
  out[kw.length + 1] = 0; // compression method 0 (zlib/deflate)
  out.set(compressed, kw.length + 2);
  return { type: "zTXt", data: out };
}

function makeCompressedITxtChunk(keyword, utf8Text, deflateOpts = {}) {
  const enc = new TextEncoder();
  const kw = enc.encode(keyword);
  const compressed = new Uint8Array(zlib.deflateSync(enc.encode(utf8Text), deflateOpts));
  const out = new Uint8Array(kw.length + 5 + compressed.length);
  out.set(kw, 0);
  out[kw.length] = 0;     // NUL after keyword
  out[kw.length + 1] = 1; // compression_flag = 1
  out[kw.length + 2] = 0; // compression_method = 0
  out[kw.length + 3] = 0; // empty language tag NUL
  out[kw.length + 4] = 0; // empty translated keyword NUL
  out.set(compressed, kw.length + 5);
  return { type: "iTXt", data: out };
}

test("Wave1A-1: inflateZlibSync matches Node zlib across stored/fixed/dynamic deflate; zTXt, compressed iTXt, Latin-1 tEXt, RoleplayHubCard & ensurePngBytes", async () => {
  // 1. Verify pure-JS inflateZlibSync across all 3 RFC 1951 block types
  const samplePayload = new TextEncoder().encode(
    "角色卡工坊测试数据\n".repeat(120) + JSON.stringify({ name: "星野", tags: ["学院", "悬疑"], desc: "A".repeat(400) })
  );
  for (const opts of [
    { level: 0 }, // BTYPE 0: stored
    { strategy: zlib.constants.Z_FIXED }, // BTYPE 1: fixed Huffman
    { level: 9 }, // BTYPE 2: dynamic Huffman
  ]) {
    const deflated = new Uint8Array(zlib.deflateSync(samplePayload, opts));
    const inflated = inflateZlibSync(deflated);
    assert.deepEqual(inflated, samplePayload, `inflateZlibSync mismatch for ${JSON.stringify(opts)}`);
  }

  // 2. Latin-1 tEXt preserves 0x80..0xFF bytes without U+FFFD corruption
  const latin1Val = "caf\u00e9 \u00a9 2026 \u00ff";
  const textData = encodeTextChunk("Comment", latin1Val);
  const decodedText = decodeTextChunk(textData);
  assert.equal(decodedText.keyword, "Comment");
  assert.equal(decodedText.text, latin1Val);
  assert.ok(!decodedText.text.includes("\uFFFD"));

  // 3. zTXt character card import (compressed base64 chara)
  const cardV3 = { spec: "chara_card_v3", spec_version: "3.0", data: { name: "压缩角色", description: "来自zTXt" } };
  const ztxtPng = makeMinimalPng([makeZTxtChunk("chara", encodeCharaJsonToBase64(cardV3))]);
  const fromZTxt = extractCharaDataFromPng(ztxtPng);
  assert.equal(fromZTxt?.data?.name, "压缩角色");
  assert.equal(fromZTxt?.data?.description, "来自zTXt");

  // 4. Compressed iTXt (compression_flag = 1) import
  const compItxtPng = makeMinimalPng([makeCompressedITxtChunk("ccv3", encodeCharaJsonToBase64(cardV3))]);
  const fromCompITxt = extractCharaDataFromPng(compItxtPng);
  assert.equal(fromCompITxt?.data?.name, "压缩角色");

  // 5. RP-Hub 1.6 soft-lock RoleplayHubCard write + read roundtrip (strips chara/ccv3, writes iTXt RoleplayHubCard + rp_hub_credit)
  const basePng = makeMinimalPng();
  const lockedPng = injectCharaDataIntoPng(basePng, cardV3, { rphubOnlyLock: true, credit: "作者：星河" });
  const chunks = findTextChunks(lockedPng, ["chara", "ccv3", "RoleplayHubCard", "rp_hub_credit"]);
  assert.equal(chunks.chara, undefined, "rphubOnlyLock must strip chara");
  assert.equal(chunks.ccv3, undefined, "rphubOnlyLock must strip ccv3");
  assert.ok(chunks.RoleplayHubCard?.startsWith("{"), "RoleplayHubCard must store raw JSON in iTXt");
  assert.equal(chunks.rp_hub_credit, "作者：星河");
  const fromLocked = extractCharaDataFromPng(lockedPng);
  assert.equal(fromLocked?.data?.name, "压缩角色");

  // Also supports base64-encoded RoleplayHubCard, rp_hub_lock & case-insensitive variants
  const b64LockedPng = makeMinimalPng([makeCompressedITxtChunk("roleplayhubcard", encodeCharaJsonToBase64(cardV3))]);
  assert.equal(extractCharaDataFromPng(b64LockedPng)?.data?.name, "压缩角色");
  const rpHubLockPng = makeMinimalPng([{ type: "iTXt", data: encodeITxtChunk("rp_hub_lock", JSON.stringify(cardV3)) }]);
  assert.equal(extractCharaDataFromPng(rpHubLockPng)?.data?.name, "压缩角色");

  // rphubOnlyLock places RoleplayHubCard iTXt right after IHDR (before IDAT) and strips CHARA/character case-insensitively
  const pngWithIdatAndLegacy = makeMinimalPng([
    { type: "tEXt", data: encodeTextChunk("CHARA", encodeCharaJsonToBase64(cardV3)) },
    { type: "tEXt", data: encodeTextChunk("character", encodeCharaJsonToBase64(cardV3)) },
    { type: "IDAT", data: new Uint8Array([1, 2, 3, 4]) },
  ]);
  const lockedOrdered = injectCharaDataIntoPng(pngWithIdatAndLegacy, cardV3, { rphubOnlyLock: true });
  const parsedTypes = parsePngChunks(lockedOrdered).map((c) => c.type);
  const ihdrIdx = parsedTypes.indexOf("IHDR");
  const itxtIdx = parsedTypes.indexOf("iTXt");
  const idatIdx = parsedTypes.indexOf("IDAT");
  assert.ok(ihdrIdx === 0 && itxtIdx === 1 && itxtIdx < idatIdx, `expected iTXt right after IHDR before IDAT, got ${JSON.stringify(parsedTypes)}`);
  const remainingLegacy = findTextChunks(lockedOrdered, ["chara", "character", "ccv3", "roleplayhubcard"], { caseInsensitive: true });
  assert.equal(remainingLegacy.chara, undefined, "CHARA must be stripped case-insensitively");
  assert.equal(remainingLegacy.character, undefined, "character must be stripped case-insensitively");
  assert.ok(remainingLegacy.roleplayhubcard?.startsWith("{"));

  // 6. ensurePngBytes passes through valid PNG and throws clear Chinese error on non-PNG in Node
  assert.equal(isPngBytes(basePng), true);
  assert.equal(await ensurePngBytes(basePng), basePng);
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
  assert.equal(isPngBytes(fakeJpeg), false);
  await assert.rejects(() => ensurePngBytes(fakeJpeg, "image/jpeg"), /不是标准 PNG 格式/);
});

test("Wave1A-2: snapshots.rollback preserves unsnapshotted edits via pre-rollback snapshot, beforeCommit returns modified object, and async event-bus holds onAfterInvoke until settled", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  let card = await kernel.cards.create({ name: "V1", description: "初版" });
  const initSnaps = await kernel.snapshots.list(card.id);
  const snapV1 = initSnaps[0];

  // Unsnapshotted manual edit (reason: "edit")
  card = await kernel.cards.commit(card.id, card.rev, { ...card.data, name: "V2-手改", description: "未打快照的珍贵手改" }, { reason: "edit" });
  assert.equal((await kernel.snapshots.list(card.id)).length, 1, "manual edit does not create snapshot");

  // Rollback to V1 MUST auto-create a pre-rollback snapshot preserving V2-手改!
  card = await kernel.snapshots.rollback(card.id, snapV1.id);
  assert.equal(card.data.name, "V1");
  const snapsAfter = await kernel.snapshots.list(card.id);
  const preRollback = snapsAfter.find((s) => s.reason === "pre-rollback");
  assert.ok(preRollback, "rollback must automatically create pre-rollback protection snapshot");
  assert.equal(preRollback.data.name, "V2-手改");
  assert.equal(preRollback.data.description, "未打快照的珍贵手改");

  // User can recover V2-手改 by rolling back to pre-rollback snapshot
  card = await kernel.snapshots.rollback(card.id, preRollback.id);
  assert.equal(card.data.name, "V2-手改");

  // beforeCommit returning a modified card data object directly
  const unsub = kernel.events.addHook("beforeCommit", ({ next }) => {
    return { ...next, name: `${next.name} [hooked]` };
  });
  card = await kernel.cards.commit(card.id, card.rev, { ...card.data, name: "V3" }, { reason: "edit" });
  unsub();
  assert.equal(card.data.name, "V3 [hooked]");

  // event-bus async hook holds onAfterInvoke until Promise settles (resolve & reject)
  const bus = createEventBus();
  const trace = [];
  bus.addHook("testResolve", async (ctx) => {
    trace.push("hook-start");
    await new Promise((r) => setTimeout(r, 15));
    trace.push("hook-end");
    return { ...ctx, ok: true };
  });
  const res = await bus.runHooks("testResolve", { ok: false }, {
    onBeforeInvoke: () => trace.push("before"),
    onAfterInvoke: () => trace.push("after"),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(trace, ["before", "hook-start", "hook-end", "after"]);

  const rejTrace = [];
  bus.addHook("testReject", async () => {
    rejTrace.push("hook-start");
    await new Promise((r) => setTimeout(r, 10));
    rejTrace.push("hook-throw");
    throw new Error("async_boom");
  });
  await assert.rejects(
    () => bus.runHooks("testReject", {}, {
      onBeforeInvoke: () => rejTrace.push("before"),
      onAfterInvoke: () => rejTrace.push("after"),
    }),
    /async_boom/
  );
  assert.deepEqual(rejTrace, ["before", "hook-start", "hook-throw", "after"]);
});

test("Wave1A-3: applyDiffsToCharacter matches whitespace-normalized hunks via flexMatch and reports failed hunks", () => {
  const char = {
    name: "测试卡",
    description: "  第一行设定   \n  第二行设定  ",
    personality: "冷静果断",
  };
  const res = applyDiffsToCharacter(char, [
    {
      field: "description",
      selected: true,
      find: "  第一行设定\n  第二行设定",
      replace: "  第一行已更新\n  第二行已更新",
    },
    {
      field: "personality",
      selected: true,
      find: "不存在的片段",
      replace: "替换失败",
    },
  ]);
  assert.equal(res.count, 1);
  assert.ok(res.character.description.includes("第一行已更新"));
  assert.equal(res.character.personality, "冷静果断");
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].field, "personality");
  assert.equal(res.failed[0].reason, "MATCH_NOT_FOUND");
});

test("Wave1A-4: ai-driver mid-stream abort cancels reader immediately, unindexed tool_calls merge cleanly, and 429/503 retry with Retry-After", async () => {
  const origFetch = globalThis.fetch;
  const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://mock.test/v1", model: "test-model" }) });
  const secretCtx = { getSecret: () => "sk-test" };

  try {
    // 1. Mid-stream AbortController.abort() immediately cancels SSE reader & aborts fetch signal
    let readerCancelled = false;
    let fetchSignalAborted = false;
    const extCtrl = new AbortController();
    globalThis.fetch = async (_url, init) => {
      init.signal.addEventListener("abort", () => { fetchSignalAborted = true; });
      let chunkIdx = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        body: {
          getReader() {
            return {
              async read() {
                if (chunkIdx === 0) {
                  chunkIdx++;
                  return { done: false, value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n') };
                }
                // Stall forever on chunk 2 unless aborted
                return new Promise(() => {});
              },
              async cancel() { readerCancelled = true; },
              releaseLock() {},
            };
          },
        },
      };
    };
    const pAbort = driver({ messages: [{ role: "user", content: "hi" }], stream: true, signal: extCtrl.signal }, secretCtx);
    setTimeout(() => extCtrl.abort(new Error("user_stopped")), 15);
    await assert.rejects(() => pAbort, /user_stopped/);
    assert.equal(readerCancelled, true, "mid-stream abort must call reader.cancel()");
    assert.equal(fetchSignalAborted, true, "mid-stream abort must keep req.signal bound to fetch AbortController");

    // 2. Unindexed multi-chunk tool_calls with split function.name (including repeated substrings)
    const unindexedSse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"a"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"a_tool"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\\"k\\":\\"v\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_2","function":{"name":"second_"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"tool","arguments":"{}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    globalThis.fetch = async () => {
      let i = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        body: {
          getReader() {
            return {
              async read() {
                if (i >= unindexedSse.length) return { done: true, value: undefined };
                return { done: false, value: new TextEncoder().encode(unindexedSse[i++]) };
              },
              cancel() {},
              releaseLock() {},
            };
          },
        },
      };
    };
    const rTools = await driver({ messages: [{ role: "user", content: "call tools" }], stream: true }, secretCtx);
    assert.equal(rTools.toolCalls.length, 2, "must not duplicate unindexed split tool_calls");
    assert.equal(rTools.toolCalls[0].id, "call_1");
    assert.equal(rTools.toolCalls[0].name, "aa_tool");
    assert.deepEqual(rTools.toolCalls[0].args, { k: "v" });
    assert.equal(rTools.toolCalls[1].id, "call_2");
    assert.equal(rTools.toolCalls[1].name, "second_tool");

    // 2b. Echoing proxy (LiteLLM / vLLM / NewAPI) repeating full function.name + id on every delta chunk
    const echoingSse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"batch_read","arguments":"{\\"a\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"batch_read","arguments":"1}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    globalThis.fetch = async () => {
      let i = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        body: {
          getReader() {
            return {
              async read() {
                if (i >= echoingSse.length) return { done: true, value: undefined };
                return { done: false, value: new TextEncoder().encode(echoingSse[i++]) };
              },
              cancel() {},
              releaseLock() {},
            };
          },
        },
      };
    };
    const rEcho = await driver({ messages: [{ role: "user", content: "echo proxy" }], stream: true }, secretCtx);
    assert.equal(rEcho.toolCalls.length, 1);
    assert.equal(rEcho.toolCalls[0].name, "batch_read", "echoing proxy must not duplicate function.name");
    assert.deepEqual(rEcho.toolCalls[0].args, { a: 1 });

    // 3. 429 (with Retry-After) + 503 retry -> 200 success
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (attempts === 1) {
        return {
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
          headers: { get: (k) => (k.toLowerCase() === "retry-after" ? "0.005" : "") },
          text: async () => "rate limited",
        };
      }
      if (attempts === 2) {
        return {
          ok: false,
          status: 503,
          statusText: "Service Unavailable",
          headers: { get: () => "" },
          text: async () => "upstream unavailable",
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ choices: [{ message: { content: "recovered" }, finish_reason: "stop" }] }),
      };
    };
    const rRetry = await driver({ messages: [{ role: "user", content: "retry me" }], stream: false, _retryBaseMs: 5 }, secretCtx);
    assert.equal(attempts, 3);
    assert.equal(rRetry.output, "recovered");
  } finally {
    globalThis.fetch = origFetch;
  }
});
