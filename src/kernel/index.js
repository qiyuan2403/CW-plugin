import { createEventBus } from "./event-bus.js";
import { createScheduler } from "./scheduler.js";
import { createSecretVault } from "./secret-vault.js";
import { exportRphubCard, normalizeRphubImport } from "./compat/rphub-profile.js";
import { normalizeWorldbookEntry } from "./compat/worldbook.js";
import { normalizeRegexScript, mergePreserveRegexScript } from "./compat/regex.js";
import { normalizeUiTemplate } from "./compat/ui-template.js";
import { TARGET_FIELDS, FIELD_LABELS, flexMatch, replaceFirst, extractBalancedJson, fixAndParse, diffText, compactDiffParts } from "./patch-engine.js";
import { esc } from "./esc.js";
import { simulateCardWorldbook, verifyCardDomain, computeCardPatchDeltaCheck, simulateRegexPipeline, assembleCardPromptStack, sanitizeGeneratedWorldbookKeys } from "./card-verifier.js";
import { createRphubSourceIndex } from "./rphub-source-index.js";
import { createWorkspaceNamespaceStore, createMarkdownSkillsStore } from "./workspace-ns.js";
import { hydrateMerkleManifest, diffMerkleManifests } from "./merkle-store.js";
import { buildForwardSnapshot, hydrateSingleDeltaSnapshot, hydrateDeltaSnapshots, measureDeltaSnapshotBytes, diffCardStates } from "./delta-store.js";
import { createIncrementalSearchIndex, tokenizeForIndex } from "./search-index.js";
import { resolveModelMeta, mergeModelMeta, enrichModelsFromRemoteCatalogs } from "../runtime/model-catalog.js";
import { createMemoryStorageHAL } from "../storage/dexie-schema.js";

const ALLOWED_CARD_PATCH_FIELDS = new Set(TARGET_FIELDS);
const ALLOWED_SCALAR_MUTATE_FIELDS = new Set([...TARGET_FIELDS, "avatar_prompt", "talkativeness", "fav", "tags", "creator", "character_version"]);
const UNSAFE_MUTATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const AUTO_SNAPSHOT_REASONS = /^(ai-create|standalone-diff|patch|harness-agent|merge:|import|rphub-import|json-import|png-import|backup-import)/;

const makeId = (prefix = "c") => globalThis.crypto?.randomUUID
  ? `${prefix}_${globalThis.crypto.randomUUID()}`
  : `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}

function deepEqualCardData(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqualCardData(v, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqualCardData(a[k], b[k]));
}

const COMMIT_TRACKED_TEXT_FIELDS = [
  ...TARGET_FIELDS, "avatar_prompt",
];

function computeCommitChanges(prev = {}, next = {}) {
  const out = [];
  for (const k of COMMIT_TRACKED_TEXT_FIELDS) {
    const pv = String(prev?.[k] || ""), nv = String(next?.[k] || "");
    if (pv !== nv) out.push({ field: k, label: FIELD_LABELS[k] || k, delta: nv.length - pv.length });
  }
  const pdp = prev?.depth_prompt?.prompt || "", ndp = next?.depth_prompt?.prompt || "";
  if (pdp !== ndp || (prev?.depth_prompt?.depth ?? 4) !== (next?.depth_prompt?.depth ?? 4) || (prev?.depth_prompt?.role || "system") !== (next?.depth_prompt?.role || "system")) {
    out.push({ field: "depth_prompt", label: "深度提示词", delta: String(ndp).length - String(pdp).length });
  }
  const pWi = Array.isArray(prev?.worldInfo) ? prev.worldInfo : [], nWi = Array.isArray(next?.worldInfo) ? next.worldInfo : [];
  if (!Object.is(pWi, nWi) && !deepEqualCardData(pWi, nWi)) {
    out.push({ field: "worldInfo", label: "世界书", delta: nWi.length - pWi.length });
  }
  const pRx = Array.isArray(prev?.regexScripts) ? prev.regexScripts : [], nRx = Array.isArray(next?.regexScripts) ? next.regexScripts : [];
  if (!Object.is(pRx, nRx) && !deepEqualCardData(pRx, nRx)) {
    out.push({ field: "regexScripts", label: "正则脚本", delta: nRx.length - pRx.length });
  }
  const pUi = Array.isArray(prev?.uiTemplates) ? prev.uiTemplates : [], nUi = Array.isArray(next?.uiTemplates) ? next.uiTemplates : [];
  if (!Object.is(pUi, nUi) && !deepEqualCardData(pUi, nUi)) {
    out.push({ field: "uiTemplates", label: "UI模板", delta: nUi.length - pUi.length });
  }
  return out;
}

function buildMeta(id, card, rev, avatarHash = "") {
  const contentLen = ["description", "personality", "scenario", "first_mes"].reduce((s, k) => s + (card[k]?.length || 0), 0);
  return {
    id, name: card.name || "未命名角色",
    tags: Array.isArray(card.tags) ? card.tags.slice() : [],
    rev, avatarHash, contentLen,
    worldInfoCount: Array.isArray(card.worldInfo) ? card.worldInfo.length : 0,
    regexCount: Array.isArray(card.regexScripts) ? card.regexScripts.length : 0,
    uiCount: Array.isArray(card.uiTemplates) ? card.uiTemplates.length : 0,
    updatedAt: Date.now(),
  };
}

export function applyCanonicalMutations(baseData = {}, ops = []) {
  const list = Array.isArray(ops) ? ops : [ops];
  let next = { ...baseData };
  let appliedCount = 0;

  for (const op of list) {
    if (!op || typeof op !== "object") continue;
    const type = String(op.type || op.op || "").trim();

    if (type === "field" || type === "set_field") {
      const f = String(op.field || "").trim();
      if (!f || UNSAFE_MUTATE_KEYS.has(f)) throw new Error(`Invalid mutate field: ${f}`);
      if (f.startsWith("depth_prompt.")) {
        const sub = f.slice(13);
        if (UNSAFE_MUTATE_KEYS.has(sub)) throw new Error(`Invalid depth_prompt subfield: ${sub}`);
        next.depth_prompt = {
          depth: 4, role: "system", prompt: "", ...(next.depth_prompt || {}),
          [sub]: sub === "depth" ? (Number(op.value) || 0) : String(op.value ?? ""),
        };
      } else if (f === "tags") {
        next.tags = Array.isArray(op.value) ? op.value.map(String).filter(Boolean) : [];
      } else if (f === "alternate_greetings") {
        next.alternate_greetings = Array.isArray(op.value) ? op.value.map((g) => String(g ?? "")) : [];
      } else if (f === "fav") {
        next.fav = Boolean(op.value);
      } else if (ALLOWED_SCALAR_MUTATE_FIELDS.has(f)) {
        next[f] = String(op.value ?? "");
      } else {
        throw new Error(`Invalid mutate field: ${f}`);
      }
      appliedCount++;
    } else if (type === "replace_text") {
      const f = String(op.field || "").trim();
      if (!f || !ALLOWED_CARD_PATCH_FIELDS.has(f)) throw new Error(`Invalid patch field: ${f}`);
      const curVal = String(next[f] || ""), match = flexMatch(op.find, curVal);
      if (!match.ok) throw new Error(`Patch match failed on field ${f}`);
      next[f] = replaceFirst(curVal, match.matched, op.replace).value;
      appliedCount++;
    } else if (type === "depth_prompt") {
      const cur = next.depth_prompt || { depth: 4, role: "system", prompt: "" };
      next.depth_prompt = {
        prompt: op.prompt !== undefined ? String(op.prompt ?? "") : String(cur.prompt || ""),
        depth: op.depth !== undefined ? (Number(op.depth) || 0) : (cur.depth ?? 4),
        role: op.role || cur.role || "system",
      };
      appliedCount++;
    } else if (type === "worldbook") {
      const act = String(op.action || "update");
      const wi = Array.isArray(next.worldInfo) ? next.worldInfo.slice() : [];
      if (act === "set_all") {
        next.worldInfo = (Array.isArray(op.entries) ? op.entries : []).map(normalizeWorldbookEntry);
      } else if (act === "add") {
        const maxUid = wi.reduce((m, it) => Math.max(m, Number.isFinite(Number(it?.uid)) ? Number(it.uid) : -1), -1);
        const rawEntry = op.entry || {};
        const assignedUid = rawEntry.uid != null ? rawEntry.uid : maxUid + 1;
        wi.push(normalizeWorldbookEntry({ ...rawEntry, uid: assignedUid }));
        next.worldInfo = wi;
      } else if (act === "reorder") {
        const from = Number(op.fromIndex), to = Number(op.toIndex);
        if (from >= 0 && from < wi.length && to >= 0 && to < wi.length && from !== to) {
          wi.splice(to, 0, ...wi.splice(from, 1));
          next.worldInfo = wi;
        }
      } else {
        const idx = op.uid !== undefined && op.uid !== null
          ? wi.findIndex((x) => x && String(x.uid ?? "") === String(op.uid))
          : Number(op.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= wi.length) throw new Error(`Worldbook entry not found: ${op.uid ?? op.index}`);
        if (act === "delete") wi.splice(idx, 1);
        else wi[idx] = normalizeWorldbookEntry({ ...wi[idx], ...(op.entry || {}) });
        next.worldInfo = wi;
      }
      appliedCount++;
    } else if (type === "regex") {
      const act = String(op.action || "update");
      const rx = Array.isArray(next.regexScripts) ? next.regexScripts.slice() : [];
      if (act === "set_all") {
        next.regexScripts = (Array.isArray(op.scripts) ? op.scripts : []).map(normalizeRegexScript);
      } else if (act === "add") {
        const rawScript = op.script || {};
        rx.push(normalizeRegexScript({ id: rawScript.id || makeId("rx"), ...rawScript }));
        next.regexScripts = rx;
      } else if (act === "reorder") {
        const from = Number(op.fromIndex), to = Number(op.toIndex);
        if (from >= 0 && from < rx.length && to >= 0 && to < rx.length && from !== to) {
          rx.splice(to, 0, ...rx.splice(from, 1));
          next.regexScripts = rx;
        }
      } else {
        const idx = op.id ? rx.findIndex((x) => x && String(x.id || "") === String(op.id)) : Number(op.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= rx.length) throw new Error(`Regex script not found: ${op.id ?? op.index}`);
        if (act === "delete") rx.splice(idx, 1);
        else rx[idx] = mergePreserveRegexScript(rx[idx], op.script || {});
        next.regexScripts = rx;
      }
      appliedCount++;
    } else if (type === "ui_template") {
      const act = String(op.action || "update");
      const ui = Array.isArray(next.uiTemplates) ? next.uiTemplates.slice() : [];
      if (act === "set_all") {
        next.uiTemplates = (Array.isArray(op.templates) ? op.templates : []).map((t) => normalizeUiTemplate(t, () => makeId("ui")));
      } else if (act === "add") {
        ui.push(normalizeUiTemplate(op.template || {}, () => makeId("ui")));
        next.uiTemplates = ui;
      } else {
        let idx = op.id ? ui.findIndex((x) => x && String(x.id || "") === String(op.id)) : -1;
        if (idx < 0 && op.name) idx = ui.findIndex((x) => x && String(x.name || "").trim().toLowerCase() === String(op.name).trim().toLowerCase());
        if (idx < 0 && op.index !== undefined && op.index !== null) idx = Number(op.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= ui.length) throw new Error(`UI template not found: ${op.id ?? op.name ?? op.index}`);
        if (act === "delete" || act === "remove") ui.splice(idx, 1);
        else ui[idx] = normalizeUiTemplate({ ...ui[idx], ...(op.template || {}) }, () => makeId("ui"));
        next.uiTemplates = ui;
      }
      appliedCount++;
    } else {
      throw new Error(`Unsupported mutate op: ${type}`);
    }
  }
  return { data: next, appliedCount };
}

export function createKernel({ storage = createMemoryStorageHAL(), vault = createSecretVault(), scheduler = createScheduler(), aiDriver = null, aiConfig = null } = {}) {
  const bus = createEventBus(), cardLocks = new Map(), inHookCards = new Set(), inHookSyncCards = new Set();
  const hasChunkStore = typeof storage.putChunk === "function" && typeof storage.getChunk === "function";

  const blobs = Object.freeze({
    put: (bytes, mime = "application/octet-stream") => storage.putBlob(bytes, mime),
    get: (hash) => storage.getBlob(hash),
  });

  function withCardLock(id, task) {
    if (inHookSyncCards.has(id)) return Promise.reject(new Error(`REENTRANT_LOCK_IN_BEFORE_COMMIT: cannot acquire write lock on ${id} inside beforeCommit hook`));
    const next = (cardLocks.get(id) || Promise.resolve()).catch(() => {}).then(task);
    const cleanup = next.then(() => {}, () => {}).finally(() => { if (cardLocks.get(id) === cleanup) cardLocks.delete(id); });
    cardLocks.set(id, cleanup);
    return next;
  }

  const wrapCardRecord = (id, meta, data, { clone = true } = {}) => Object.freeze({
    blobs, id, rev: meta.rev, avatarHash: meta.avatarHash || "",
    meta: clone ? structuredClone(meta) : meta,
    data: clone ? structuredClone(data) : data,
  });

  async function readFullCardUnlocked(id) {
    const [meta, shard] = await Promise.all([storage.getMeta(id), storage.getShard(id)]);
    return meta && shard ? wrapCardRecord(id, meta, shard.data) : null;
  }

  const readFullCard = (id) => (inHookCards.has(id) ? readFullCardUnlocked(id) : withCardLock(id, () => readFullCardUnlocked(id)));

  async function requireCard(id) {
    const current = await readFullCard(id);
    if (!current) throw new Error(`Card not found: ${id}`);
    return current;
  }

  const deltaSeqByCard = new Map();
  const lastSnapStateByCard = new Map();

  async function hydrateSnapshot(rawSnap, hydratedDeltaMap = null) {
    if (!rawSnap) return null;
    if (rawSnap.deltaV2 && !rawSnap.data) {
      if (hydratedDeltaMap && hydratedDeltaMap.has(rawSnap.id)) {
        return { ...rawSnap, data: hydratedDeltaMap.get(rawSnap.id) };
      }
      const [curShard, allRaw] = await Promise.all([storage.getShard(rawSnap.cardId), storage.listSnapshots(rawSnap.cardId)]);
      const single = await hydrateSingleDeltaSnapshot(curShard?.data || null, allRaw, rawSnap.id);
      return { ...rawSnap, data: single };
    }
    if (rawSnap.merkle && !rawSnap.data && hasChunkStore) {
      const data = await hydrateMerkleManifest(storage, rawSnap.merkle);
      return { ...rawSnap, data };
    }
    return rawSnap;
  }

  async function resolveSnapshotTail(cardId, headFallbackData = null) {
    const latest = storage.getLatestSnapshot
      ? await storage.getLatestSnapshot(cardId)
      : (await storage.listSnapshots(cardId))[0];
    const cached = lastSnapStateByCard.get(cardId) || null;
    let maxSeq = deltaSeqByCard.has(cardId) ? deltaSeqByCard.get(cardId) - 1 : -1;
    if (latest?.deltaV2 && typeof latest.deltaV2.seq === "number") {
      if (latest.deltaV2.seq > maxSeq) maxSeq = latest.deltaV2.seq;
    } else if (latest && !deltaSeqByCard.has(cardId)) {
      const all = await storage.listSnapshots(cardId);
      for (const s of all) {
        if (s?.deltaV2 && typeof s.deltaV2.seq === "number" && s.deltaV2.seq > maxSeq) maxSeq = s.deltaV2.seq;
      }
    }
    const nextSeq = maxSeq + 1;
    let prevSnapData = null;
    if (cached && (!latest?.deltaV2 || cached.id === latest.id)) {
      prevSnapData = cached.data;
    } else if (latest?.deltaV2) {
      const all = await storage.listSnapshots(cardId);
      prevSnapData = await hydrateSingleDeltaSnapshot(headFallbackData, all, latest.id);
    } else if (latest?.data) {
      prevSnapData = latest.data;
    }
    deltaSeqByCard.set(cardId, nextSeq);
    if (prevSnapData) lastSnapStateByCard.set(cardId, { id: latest?.id || "", data: prevSnapData });
    return { nextSeq, prevSnapData };
  }

  async function prepareForwardSnapshot(cardId, rev, avatarHash, nextData, reason = "auto", forceBase = false, knownSeq = null, headFallbackData = null) {
    let seq = knownSeq;
    let prevSnapData = null;
    if (seq === null) {
      const tail = await resolveSnapshotTail(cardId, headFallbackData);
      seq = tail.nextSeq;
      prevSnapData = tail.prevSnapData;
    }
    deltaSeqByCard.set(cardId, seq + 1);
    const snap = buildForwardSnapshot({
      id: makeId("snap"), cardId, rev, reason, avatarHash: avatarHash || "",
      prevSnapData, nextData, forceBase, seq,
    });
    lastSnapStateByCard.set(cardId, { id: snap.id, data: nextData });
    return snap;
  }

  async function createSnapshotFromState(cardId, rev, avatarHash, data, reason = "auto") {
    const stored = await prepareForwardSnapshot(cardId, rev, avatarHash, data, reason, true, null, data);
    await storage.putSnapshot(stored);
    return { ...stored, data: structuredClone(data) };
  }

  async function finalizeCommit(id, res) {
    if (!res?.__committedEvent) return res;
    const ev = res.__committedEvent;
    bus.emit("card:committed", {
      id, rev: ev.rev, reason: ev.reason, actor: ev.actor || "host",
      snapshotId: ev.snapshot?.id || null, changedFields: ev.changedFields || [],
    });
    try { await bus.runHooks("afterCommit", { id, rev: ev.rev, reason: ev.reason, actor: ev.actor || "host", snapshot: ev.snapshot }); } catch {}
    return res.card;
  }

  async function commitInternalUnlocked(id, expectedRev, nextData, { reason = "edit", actor = "host", avatarHash, skipSnapshot } = {}) {
    const [curMeta, curShard] = await Promise.all([storage.getMeta(id), storage.getShard(id)]);
    if (!curMeta || !curShard) throw new Error(`Card not found: ${id}`);
    if (expectedRev != null && curMeta.rev !== expectedRev) {
      const err = new Error(`Revision conflict on ${id}: expected ${expectedRev}, actual ${curMeta.rev}`);
      err.code = "REV_CONFLICT";
      throw err;
    }
    let committedNext = nextData;
    if (bus.hasHooks("beforeCommit")) {
      const initialCtx = { id, prev: structuredClone(curShard.data), next: structuredClone(nextData), reason };
      const hookRes = await bus.runHooks(
        "beforeCommit",
        initialCtx,
        {
          onBeforeInvoke: () => { inHookCards.add(id); inHookSyncCards.add(id); },
          onSyncAfterInvoke: () => { inHookSyncCards.delete(id); },
          onAfterInvoke: () => { inHookCards.delete(id); },
        }
      );
      if (hookRes && typeof hookRes === "object" && !Array.isArray(hookRes)) {
        if ("next" in hookRes && hookRes.next && typeof hookRes.next === "object" && ("prev" in hookRes || "id" in hookRes || "reason" in hookRes)) {
          committedNext = hookRes.next;
        } else {
          committedNext = hookRes;
        }
      } else {
        committedNext = initialCtx.next;
      }
    }
    const finalAvatarHash = avatarHash !== undefined ? avatarHash : (curMeta.avatarHash || "");
    const changedFields = computeCommitChanges(curShard.data, committedNext);
    if (finalAvatarHash === (curMeta.avatarHash || "") && !changedFields.length && deepEqualCardData(curShard.data, committedNext)) {
      return wrapCardRecord(id, curMeta, curShard.data);
    }

    const nextRev = curMeta.rev + 1;
    const meta = buildMeta(id, committedNext, nextRev, finalAvatarHash);
    const storedData = structuredClone(committedNext);
    const shard = { id, data: storedData, updatedAt: meta.updatedAt };
    const wantSnapshot = skipSnapshot === false || (skipSnapshot === undefined && AUTO_SNAPSHOT_REASONS.test(String(reason)));

    let snapshot = null;
    let storedSnap = null;
    if (wantSnapshot) {
      storedSnap = await prepareForwardSnapshot(id, nextRev, finalAvatarHash, storedData, reason, false, null, curShard.data);
      snapshot = { ...storedSnap, data: structuredClone(storedData) };
      if (typeof storage.putCardWithSnapshotAtomic === "function") {
        await storage.putCardWithSnapshotAtomic(meta, shard, storedSnap);
      } else {
        await storage.putCardAtomic(meta, shard);
        await storage.putSnapshot(storedSnap);
      }
    } else {
      // Forward-delta v3 needs ZERO snapshot sealing when HEAD diverges on ordinary edits!
      await storage.putCardAtomic(meta, shard);
    }
    return {
      card: wrapCardRecord(id, meta, storedData),
      __committedEvent: { rev: nextRev, reason, actor, snapshot, changedFields },
    };
  }

  const commitInternal = async (id, expectedRev, nextData, opts = {}) =>
    finalizeCommit(id, await withCardLock(id, () => commitInternalUnlocked(id, expectedRev, nextData, opts)));

  const cards = Object.freeze({
    listMeta: () => storage.listMeta(),
    read: readFullCard,
    async create(initial = {}, { reason = "create", actor = "host" } = {}) {
      const { card, report } = normalizeRphubImport(initial, reason);
      if (/^ai-create/.test(String(reason || "")) && Array.isArray(card.worldInfo)) {
        card.worldInfo = sanitizeGeneratedWorldbookKeys(card.worldInfo);
      }
      const id = makeId("card"), meta = buildMeta(id, card, 1, "");
      const shard = { id, data: card, updatedAt: meta.updatedAt };
      const initSnap = await prepareForwardSnapshot(id, 1, "", card, reason, true, 0, card);
      if (typeof storage.putCardWithSnapshotAtomic === "function") {
        await storage.putCardWithSnapshotAtomic(meta, shard, initSnap);
      } else {
        await storage.putCardAtomic(meta, shard);
        await storage.putSnapshot(initSnap);
      }
      for (const q of report.quarantined || []) {
        await storage.putQuarantine({ id: makeId("q"), cardId: id, status: "pending", detail: q, createdAt: Date.now() });
      }
      bus.emit("card:created", { id, rev: 1, actor });
      return wrapCardRecord(id, meta, card);
    },
    commit: commitInternal,
    async mutate(id, ops = [], { expectedRev = null, reason = "mutate", actor = "host", skipSnapshot } = {}) {
      let appliedCount = 0;
      const res = await withCardLock(id, async () => {
        const [curMeta, curShard] = await Promise.all([storage.getMeta(id), storage.getShard(id)]);
        if (!curMeta || !curShard) throw new Error(`Card not found: ${id}`);
        if (expectedRev != null && curMeta.rev !== expectedRev) {
          const err = new Error(`Revision conflict on ${id}: expected ${expectedRev}, actual ${curMeta.rev}`);
          err.code = "REV_CONFLICT";
          throw err;
        }
        const mutated = applyCanonicalMutations(curShard.data, ops);
        appliedCount = mutated.appliedCount;
        return commitInternalUnlocked(id, expectedRev, mutated.data, { reason, actor, skipSnapshot });
      });
      return { card: await finalizeCommit(id, res), appliedCount };
    },
    async setAvatar(id, expectedRev, bytes, mime = "image/png") {
      let blobRes = null;
      const res = await withCardLock(id, async () => {
        const current = await readFullCardUnlocked(id);
        if (!current) throw new Error(`Card not found: ${id}`);
        if (expectedRev != null && current.rev !== expectedRev) {
          const err = new Error(`Revision conflict on ${id}: expected ${expectedRev}, actual ${current.rev}`);
          err.code = "REV_CONFLICT";
          throw err;
        }
        blobRes = await storage.putBlob(bytes, mime);
        return commitInternalUnlocked(id, expectedRev, current.data, { reason: "avatar-update", avatarHash: blobRes.hash });
      });
      return { card: await finalizeCommit(id, res), blob: blobRes };
    },
    async remove(id) {
      await withCardLock(id, () => storage.deleteCardAtomic(id));
      deltaSeqByCard.delete(id);
      lastSnapStateByCard.delete(id);
      try { await workspaces.unbindCardAll?.(id); } catch {}
      bus.emit("card:deleted", { id });
    },
    importRphub: (rawPayload, source = "rphub-import") => cards.create(rawPayload, { reason: source }),
    exportRphub: async (id) => exportRphubCard((await requireCard(id)).data),
  });

  const patch = Object.freeze({
    async preview(id, ops = []) {
      const current = await requireCard(id);
      const working = { ...current.data }, results = [];
      for (const op of ops) {
        const field = String(op?.field || "");
        if (!field || !ALLOWED_CARD_PATCH_FIELDS.has(field)) { results.push({ ...op, ok: false, error: "INVALID_FIELD" }); continue; }
        const original = String(working[field] || "");
        if (op.op === "replace_text") {
          const match = flexMatch(op.find, original);
          if (!match.ok) { results.push({ ...op, ok: false, error: "MATCH_NOT_FOUND" }); continue; }
          const applied = replaceFirst(original, match.matched, op.replace);
          if (applied.ok) working[field] = applied.value;
          results.push({ ...op, ok: applied.ok, before: original, after: applied.value, matched: match.matched });
        } else if (op.op === "set_field") {
          working[field] = String(op.value ?? "");
          results.push({ ...op, ok: true, before: original, after: working[field] });
        } else {
          results.push({ ...op, ok: false, error: "UNSUPPORTED_OP" });
        }
      }
      return { id, rev: current.rev, items: results };
    },
    async apply(id, expectedRev, ops = [], { reason = "patch", actor = "host", skipSnapshot } = {}) {
      for (const op of ops) {
        const field = String(op?.field || "");
        if (!field || !ALLOWED_CARD_PATCH_FIELDS.has(field)) {
          // Ensure REV_CONFLICT takes precedence if rev is stale (contract tested in Audit-M1)
          if (expectedRev != null) {
            const curMeta = await storage.getMeta(id);
            if (!curMeta) throw new Error(`Card not found: ${id}`);
            if (curMeta.rev !== expectedRev) {
              const err = new Error(`Revision conflict on ${id}: expected ${expectedRev}, actual ${curMeta.rev}`);
              err.code = "REV_CONFLICT";
              throw err;
            }
          }
          throw new Error(`Invalid patch field: ${field}`);
        }
        if (op?.op !== "replace_text" && op?.op !== "set_field") {
          if (expectedRev != null) {
            const curMeta = await storage.getMeta(id);
            if (curMeta && curMeta.rev !== expectedRev) {
              const err = new Error(`Revision conflict on ${id}: expected ${expectedRev}, actual ${curMeta.rev}`);
              err.code = "REV_CONFLICT";
              throw err;
            }
          }
          throw new Error(`Unsupported patch op: ${op?.op}`);
        }
      }
      return cards.mutate(id, ops, { expectedRev, reason, actor, skipSnapshot });
    },
  });

  const worldbook = Object.freeze({
    async query(id, keyword = "") {
      const entries = (await readFullCard(id))?.data.worldInfo || [];
      if (!keyword) return entries;
      const q = String(keyword).toLowerCase();
      return entries.filter((e) =>
        String(e.comment || e.title || "").toLowerCase().includes(q) ||
        String(e.content || "").toLowerCase().includes(q) ||
        (Array.isArray(e.keys) && e.keys.some((k) => String(k).toLowerCase().includes(q)))
      );
    },
    simulate: async (id, sampleText = "", opts = {}) => simulateCardWorldbook((await requireCard(id)).data, sampleText, opts),
  });

  const verify = Object.freeze({
    card: async (id, opts = {}) => verifyCardDomain((await requireCard(id)).data, opts),
    checkData: (cardData, opts = {}) => verifyCardDomain(cardData, opts),
    deltaCheck: (prevData, nextData, opts = {}) => computeCardPatchDeltaCheck(prevData, nextData, opts),
    regex: async (id, sampleText = "") => simulateRegexPipeline((await requireCard(id)).data, sampleText),
    promptStack: async (id, sampleText = "", opts = {}) => assembleCardPromptStack((await requireCard(id)).data, sampleText, opts),
  });

  const snapshots = Object.freeze({
    create: (cardId, reason = "manual") => withCardLock(cardId, async () => {
      const cur = await readFullCardUnlocked(cardId);
      return cur ? createSnapshotFromState(cardId, cur.rev, cur.avatarHash, cur.data, reason) : null;
    }),
    list: (cardId) => withCardLock(cardId, async () => {
      const [curShard, raw] = await Promise.all([storage.getShard(cardId), storage.listSnapshots(cardId)]);
      const deltaMap = await hydrateDeltaSnapshots(curShard?.data || null, raw);
      return Promise.all(raw.map((item) => hydrateSnapshot(item, deltaMap)));
    }),
    listMetaOnly: (cardId) => storage.listSnapshots(cardId),
    diff: (cardId, snapIdA, snapIdB) => withCardLock(cardId, async () => {
      const [a, b] = await Promise.all([storage.getSnapshot(snapIdA), storage.getSnapshot(snapIdB)]);
      if (!a || !b || a.cardId !== cardId || b.cardId !== cardId) throw new Error("Snapshot not found");
      if (a.merkle && b.merkle) return diffMerkleManifests(a.merkle, b.merkle);
      const [ha, hb] = await Promise.all([hydrateSnapshot(a), hydrateSnapshot(b)]);
      return diffCardStates(ha.data, hb.data);
    }),
    async rollback(cardId, snapId, { actor = "host" } = {}) {
      const res = await withCardLock(cardId, async () => {
        const [current, rawSnap] = await Promise.all([readFullCardUnlocked(cardId), storage.getSnapshot(snapId)]);
        const snap = await hydrateSnapshot(rawSnap);
        if (!current || !snap || snap.cardId !== cardId) throw new Error("Snapshot not found");
        const tail = await resolveSnapshotTail(cardId, current.data);
        if (!tail.prevSnapData || !deepEqualCardData(current.data, tail.prevSnapData)) {
          const preSnap = await prepareForwardSnapshot(
            cardId, current.rev, current.avatarHash, current.data, "pre-rollback", false, null, current.data
          );
          await storage.putSnapshot(preSnap);
        }
        return commitInternalUnlocked(cardId, current.rev, snap.data, { reason: `rollback:${snapId}`, actor, avatarHash: snap.avatarHash, skipSnapshot: true });
      });
      return finalizeCommit(cardId, res);
    },
    importLegacy: (cardId, s) => storage.putSnapshot({
      id: makeId("snap_legacy"), cardId, rev: 0, reason: s.reason || "legacy",
      avatarHash: "", data: s.data || s, createdAt: s.ts || Date.now(),
    }),
    stats: async (cardId) => {
      const raw = await storage.listSnapshots(cardId);
      let manifestBytes = 0, merkleCount = 0, deltaCount = 0;
      for (const s of raw) {
        if (s.merkle) merkleCount++;
        if (s.deltaV2) { deltaCount++; manifestBytes += measureDeltaSnapshotBytes(s); }
        else manifestBytes += JSON.stringify(s).length;
      }
      const chunkInfo = typeof storage.chunkStats === "function" ? storage.chunkStats() : { count: 0, bytes: 0 };
      return { count: raw.length, deltaCount, merkleCount, manifestBytes, chunkInfo };
    },
  });

  const kv = Object.freeze({
    get: (ns, key) => storage.kvGet(ns, key),
    set: (ns, key, val) => storage.kvSet(ns, key, val),
    delete: (ns, key) => storage.kvDelete(ns, key),
  });
  const workspaces = createWorkspaceNamespaceStore({ kv });

  const readAiCfg = async () => {
    const raw = aiConfig?.get ? aiConfig.get() : ((await kv.get("ai", "config")) || {});
    const models = Array.isArray(raw.models) ? raw.models.map(String).filter(Boolean) : [];
    const modelMeta = raw.modelMeta && typeof raw.modelMeta === "object" ? structuredClone(raw.modelMeta) : {};
    return {
      baseUrl: String(raw.baseUrl || ""),
      model: String(raw.model || ""),
      models,
      slot: String(raw.slot || "balanced"),
      slots: raw.slots && typeof raw.slots === "object" ? { ...raw.slots } : {},
      stream: raw.stream !== false,
      modelMeta,
    };
  };

  let aiCfgQueue = Promise.resolve();
  const writeAiCfg = (mutator) => {
    const nextOp = aiCfgQueue.catch(() => {}).then(async () => {
      const cur = aiConfig?.get ? structuredClone(aiConfig.get()) : structuredClone((await kv.get("ai", "config")) || {});
      const next = (await mutator(cur)) || cur;
      if (aiConfig?.set) aiConfig.set(next);
      await kv.set("ai", "config", next);
      bus.emit("ai:config-changed", { model: next.model || "", modelsCount: Array.isArray(next.models) ? next.models.length : 0 });
      return readAiCfg();
    });
    aiCfgQueue = nextOp.then(() => {}, () => {});
    return nextOp;
  };

  const ai = Object.freeze({
    async invoke(req) {
      if (!aiDriver) throw new Error("AI driver not configured");
      scheduler.setBackgroundPaused(true);
      try { return await aiDriver(req, { getSecret: (k) => vault.getInternal(k) }); }
      finally { scheduler.setBackgroundPaused(false); }
    },
    getConfig: () => readAiCfg(),
    async getModelMeta(modelId) {
      const cfg = await readAiCfg();
      return resolveModelMeta(modelId || cfg.model, cfg.modelMeta);
    },
    async listModels() {
      const cfg = await readAiCfg();
      const ids = [...new Set([...(cfg.models || []), ...(cfg.model ? [cfg.model] : [])])];
      return ids.map((id) => resolveModelMeta(id, cfg.modelMeta));
    },
    async setModel(modelId) {
      const id = String(modelId || "").trim();
      if (!id) throw new Error("模型 ID 不能为空");
      return writeAiCfg((cur) => {
        const models = Array.isArray(cur.models) ? cur.models.slice() : [];
        if (!models.includes(id)) models.unshift(id);
        const slot = cur.slot || "balanced";
        const slots = { ...(cur.slots || {}), [slot]: id };
        return { ...cur, model: id, models, slots };
      });
    },
    async setModelMeta(modelId, patchVal) {
      const id = String(modelId || "").trim();
      if (!id) throw new Error("模型 ID 不能为空");
      await writeAiCfg((cur) => {
        const prevMap = cur.modelMeta && typeof cur.modelMeta === "object" ? { ...cur.modelMeta } : {};
        prevMap[id] = mergeModelMeta(id, prevMap[id], patchVal, { source: "manual" });
        return { ...cur, modelMeta: prevMap };
      });
      return this.getModelMeta(id);
    },
    async enrichModels(opts = {}) {
      const cfg = await readAiCfg();
      const targetIds = Array.isArray(opts.modelIds) && opts.modelIds.length
        ? opts.modelIds
        : [...new Set([...(cfg.models || []), ...(cfg.model ? [cfg.model] : [])])];
      const res = await enrichModelsFromRemoteCatalogs(targetIds, {
        fetchFn: opts.fetchFn,
        signal: opts.signal,
        existingMeta: cfg.modelMeta,
        force: Boolean(opts.force),
      });
      await writeAiCfg((cur) => {
        const merged = { ...(cur.modelMeta && typeof cur.modelMeta === "object" ? cur.modelMeta : {}) };
        for (const [mid, val] of Object.entries(res.meta || {})) {
          if (merged[mid]?.source === "manual" && !opts.force) continue;
          merged[mid] = val;
        }
        return { ...cur, modelMeta: merged };
      });
      return res;
    },
  });

  const search = createIncrementalSearchIndex({ cards, events: bus, kv });
  const utils = Object.freeze({ esc, flexMatch, replaceFirst, extractBalancedJson, fixAndParse, canonicalJson, diffText, compactDiffParts, tokenizeForIndex });

  return Object.freeze({
    blobs, cards, patch, worldbook, verify, snapshots, search, utils, ai, kv, scheduler,
    rphubSource: createRphubSourceIndex({ kv }),
    workspaces,
    skills: createMarkdownSkillsStore({ kv }),
    vault: Object.freeze({ set: vault.set, delete: vault.delete, has: vault.has, keys: vault.keys, clear: vault.clear }),
    events: bus,
    quarantine: Object.freeze({ list: (cardId) => storage.listQuarantine(cardId) }),
  });
}
