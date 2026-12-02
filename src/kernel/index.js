import { createEventBus } from "./event-bus.js";
import { createScheduler } from "./scheduler.js";
import { createSecretVault } from "./secret-vault.js";
import { exportRphubCard, normalizeRphubImport } from "./compat/rphub-profile.js";
import { TARGET_FIELDS, flexMatch, replaceFirst } from "./patch-engine.js";
import { simulateCardWorldbook, verifyCardDomain, simulateRegexPipeline, assembleCardPromptStack } from "./card-verifier.js";
import { createRphubSourceIndex } from "./rphub-source-index.js";
import { createWorkspaceNamespaceStore, createMarkdownSkillsStore } from "./workspace-ns.js";
import { createMemoryStorageHAL } from "../storage/dexie-schema.js";

const ALLOWED_CARD_PATCH_FIELDS = new Set(TARGET_FIELDS);

function makeId(prefix = "c") {
  if (globalThis.crypto?.randomUUID) return `${prefix}_${globalThis.crypto.randomUUID()}`;
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function deepEqualCardData(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualCardData(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqualCardData(a[k], b[k])) return false;
  }
  return true;
}

function buildMeta(id, card, rev, avatarHash = "") {
  const contentLen =
    (card.description?.length || 0) +
    (card.personality?.length || 0) +
    (card.scenario?.length || 0) +
    (card.first_mes?.length || 0);
  return {
    id,
    name: card.name || "未命名角色",
    tags: Array.isArray(card.tags) ? card.tags.slice() : [],
    rev,
    avatarHash,
    contentLen,
    worldInfoCount: Array.isArray(card.worldInfo) ? card.worldInfo.length : 0,
    regexCount: Array.isArray(card.regexScripts) ? card.regexScripts.length : 0,
    uiCount: Array.isArray(card.uiTemplates) ? card.uiTemplates.length : 0,
    updatedAt: Date.now(),
  };
}

export function createKernel({ storage = createMemoryStorageHAL(), vault = createSecretVault(), scheduler = createScheduler(), aiDriver = null } = {}) {
  const bus = createEventBus();
  const cardLocks = new Map();

  const blobs = Object.freeze({
    put: (bytes, mime = "application/octet-stream") => storage.putBlob(bytes, mime),
    get: (hash) => storage.getBlob(hash),
  });

  function withCardLock(id, task) {
    const prev = cardLocks.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const cleanup = next.then(() => {}, () => {}).finally(() => {
      if (cardLocks.get(id) === cleanup) cardLocks.delete(id);
    });
    cardLocks.set(id, cleanup);
    return next;
  }

  function wrapCardRecord(id, meta, data, { clone = true } = {}) {
    return Object.freeze({
      blobs,
      id,
      rev: meta.rev,
      avatarHash: meta.avatarHash || "",
      meta: clone ? structuredClone(meta) : meta,
      data: clone ? structuredClone(data) : data,
    });
  }

  async function readFullCardUnlocked(id) {
    const [meta, shard] = await Promise.all([storage.getMeta(id), storage.getShard(id)]);
    if (!meta || !shard) return null;
    return wrapCardRecord(id, meta, shard.data, { clone: true });
  }

  async function readFullCard(id) {
    return withCardLock(id, () => readFullCardUnlocked(id));
  }

  async function createSnapshotFromState(cardId, rev, avatarHash, data, reason = "auto") {
    const snap = {
      id: makeId("snap"),
      cardId,
      rev,
      reason,
      avatarHash: avatarHash || "",
      data: structuredClone(data),
      createdAt: Date.now(),
    };
    await storage.putSnapshot(snap);
    return snap;
  }

  async function createSnapshotInternal(cardId, reason = "auto") {
    return withCardLock(cardId, async () => {
      const current = await readFullCardUnlocked(cardId);
      if (!current) return null;
      return createSnapshotFromState(cardId, current.rev, current.avatarHash, current.data, reason);
    });
  }

  const AUTO_SNAPSHOT_REASONS = /^(ai-create|standalone-diff|patch|harness-agent|merge:|import|rphub-import|json-import|png-import|backup-import)/;

  async function commitInternal(id, expectedRev, nextData, opts = {}) {
    const res = await withCardLock(id, () => commitInternalUnlocked(id, expectedRev, nextData, opts));
    if (res && res.__committedEvent) {
      const ev = res.__committedEvent;
      bus.emit("card:committed", { id, rev: ev.rev, reason: ev.reason, snapshotId: ev.snapshot?.id || null });
      try { await bus.runHooks("afterCommit", { id, rev: ev.rev, reason: ev.reason, snapshot: ev.snapshot }); } catch (_hookErr) {}
      return res.card;
    }
    return res;
  }

  async function commitInternalUnlocked(id, expectedRev, nextData, { reason = "edit", avatarHash, skipSnapshot } = {}) {
    const [curMeta, curShard] = await Promise.all([storage.getMeta(id), storage.getShard(id)]);
    if (!curMeta || !curShard) throw new Error(`Card not found: ${id}`);
    if (expectedRev != null && curMeta.rev !== expectedRev) {
      const err = new Error(`Revision conflict on ${id}: expected ${expectedRev}, actual ${curMeta.rev}`);
      err.code = "REV_CONFLICT";
      throw err;
    }

    const hookCtx = await bus.runHooks("beforeCommit", { id, prev: curShard.data, next: structuredClone(nextData), reason });
    const finalAvatarHash = avatarHash !== undefined ? avatarHash : (curMeta.avatarHash || "");

    // Fast structural dirty check: short-circuits on first mismatch without giant JSON.stringify allocations
    if (finalAvatarHash === (curMeta.avatarHash || "") && deepEqualCardData(curShard.data, hookCtx.next)) {
      return wrapCardRecord(id, curMeta, curShard.data, { clone: true });
    }

    const nextRev = curMeta.rev + 1;
    const meta = buildMeta(id, hookCtx.next, nextRev, finalAvatarHash);
    const shard = { id, data: hookCtx.next, updatedAt: meta.updatedAt };

    await storage.putCardAtomic(meta, shard);
    let snapshot = null;
    const shouldSnap = skipSnapshot === false || (skipSnapshot === undefined && AUTO_SNAPSHOT_REASONS.test(String(reason)));
    if (shouldSnap) {
      const existingSnaps = await storage.listSnapshots(id);
      const latest = existingSnaps[0];
      const isDup = latest && latest.avatarHash === finalAvatarHash && deepEqualCardData(latest.data, hookCtx.next);
      if (!isDup) {
        snapshot = await createSnapshotFromState(id, nextRev, finalAvatarHash, hookCtx.next, reason);
      }
    }
    const freshCard = wrapCardRecord(id, meta, hookCtx.next, { clone: true });
    return { card: freshCard, __committedEvent: { rev: nextRev, reason, snapshot } };
  }

  const cards = Object.freeze({
    listMeta: () => storage.listMeta(),
    read: (id) => readFullCard(id),
    async create(initial = {}, { reason = "create" } = {}) {
      const { card, report } = normalizeRphubImport(initial, reason);
      const id = makeId("card");
      const meta = buildMeta(id, card, 1, "");
      await storage.putCardAtomic(meta, { id, data: card, updatedAt: meta.updatedAt });
      if (report.quarantined?.length) {
        for (const q of report.quarantined) {
          await storage.putQuarantine({ id: makeId("q"), cardId: id, status: "pending", detail: q, createdAt: Date.now() });
        }
      }
      await createSnapshotFromState(id, 1, "", card, reason);
      bus.emit("card:created", { id, rev: 1 });
      return wrapCardRecord(id, meta, card, { clone: true });
    },
    commit: (id, expectedRev, nextData, opts) => commitInternal(id, expectedRev, nextData, opts),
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
        return commitInternalUnlocked(id, expectedRev, current.data, {
          reason: "avatar-update",
          avatarHash: blobRes.hash,
        });
      });
      let updated = res;
      if (res && res.__committedEvent) {
        const ev = res.__committedEvent;
        bus.emit("card:committed", { id, rev: ev.rev, reason: ev.reason, snapshotId: ev.snapshot?.id || null });
        try { await bus.runHooks("afterCommit", { id, rev: ev.rev, reason: ev.reason, snapshot: ev.snapshot }); } catch (_hookErr) {}
        updated = res.card;
      }
      return { card: updated, blob: blobRes };
    },
    async remove(id) {
      await withCardLock(id, async () => {
        await storage.deleteCardAtomic(id);
      });
      bus.emit("card:deleted", { id });
    },
    async importRphub(rawPayload, source = "rphub-import") {
      return cards.create(rawPayload, { reason: source });
    },
    async exportRphub(id) {
      const current = await readFullCard(id);
      if (!current) throw new Error(`Card not found: ${id}`);
      return exportRphubCard(current.data);
    },
  });

  const patch = Object.freeze({
    async preview(id, ops = []) {
      const current = await readFullCard(id);
      if (!current) throw new Error(`Card not found: ${id}`);
      const working = structuredClone(current.data);
      const results = [];
      for (const op of ops) {
        const field = String(op?.field || "");
        if (!field || !ALLOWED_CARD_PATCH_FIELDS.has(field)) {
          results.push({ ...op, ok: false, error: "INVALID_FIELD" });
          continue;
        }
        const original = String(working[field] || "");
        if (op.op === "replace_text") {
          const match = flexMatch(op.find, original);
          if (!match.ok) {
            results.push({ ...op, ok: false, error: "MATCH_NOT_FOUND" });
            continue;
          }
          const applied = replaceFirst(original, match.matched, op.replace);
          if (applied.ok) working[field] = applied.value;
          results.push({ ...op, ok: applied.ok, before: original, after: applied.value, matched: match.matched });
        } else if (op.op === "set_field") {
          const val = String(op.value ?? "");
          working[field] = val;
          results.push({ ...op, ok: true, before: original, after: val });
        } else {
          results.push({ ...op, ok: false, error: "UNSUPPORTED_OP" });
        }
      }
      return { id, rev: current.rev, items: results };
    },
    async apply(id, expectedRev, ops = [], { reason = "patch", skipSnapshot } = {}) {
      let appliedCount = 0;
      const res = await withCardLock(id, async () => {
        const current = await readFullCardUnlocked(id);
        if (!current) throw new Error(`Card not found: ${id}`);
        const next = structuredClone(current.data);
        for (const op of ops) {
          const field = String(op?.field || "");
          if (!field || !ALLOWED_CARD_PATCH_FIELDS.has(field)) {
            throw new Error(`Invalid patch field: ${field}`);
          }
          if (op.op === "replace_text") {
            const curVal = String(next[field] || "");
            const match = flexMatch(op.find, curVal);
            if (!match.ok) throw new Error(`Patch match failed on field ${field}`);
            const rep = replaceFirst(curVal, match.matched, op.replace);
            next[field] = rep.value;
            appliedCount += 1;
          } else if (op.op === "set_field") {
            next[field] = String(op.value ?? "");
            appliedCount += 1;
          } else {
            throw new Error(`Unsupported patch op: ${op?.op}`);
          }
        }
        return commitInternalUnlocked(id, expectedRev, next, { reason, skipSnapshot });
      });
      let committed = res;
      if (res && res.__committedEvent) {
        const ev = res.__committedEvent;
        bus.emit("card:committed", { id, rev: ev.rev, reason: ev.reason, snapshotId: ev.snapshot?.id || null });
        try { await bus.runHooks("afterCommit", { id, rev: ev.rev, reason: ev.reason, snapshot: ev.snapshot }); } catch (_hookErr) {}
        committed = res.card;
      }
      return { card: committed, appliedCount };
    },
  });

  const worldbook = Object.freeze({
    async query(id, keyword = "") {
      const current = await readFullCard(id);
      if (!current) return [];
      const entries = current.data.worldInfo || [];
      if (!keyword) return entries;
      const q = String(keyword).toLowerCase();
      return entries.filter((e) =>
        String(e.comment || e.title || "").toLowerCase().includes(q) ||
        String(e.content || "").toLowerCase().includes(q) ||
        (Array.isArray(e.keys) && e.keys.some((k) => String(k).toLowerCase().includes(q)))
      );
    },
    async simulate(id, sampleText = "", opts = {}) {
      const current = await readFullCard(id);
      if (!current) throw new Error(`Card not found: ${id}`);
      return simulateCardWorldbook(current.data, sampleText, opts);
    },
  });

  const verify = Object.freeze({
    async card(id) {
      const current = await readFullCard(id);
      if (!current) throw new Error(`Card not found: ${id}`);
      return verifyCardDomain(current.data);
    },
    async regex(id, sampleText = "") {
      const current = await readFullCard(id);
      if (!current) throw new Error(`Card not found: ${id}`);
      return simulateRegexPipeline(current.data, sampleText);
    },
    async promptStack(id, sampleText = "", opts = {}) {
      const current = await readFullCard(id);
      if (!current) throw new Error(`Card not found: ${id}`);
      return assembleCardPromptStack(current.data, sampleText, opts);
    },
  });

  const snapshots = Object.freeze({
    create: (cardId, reason = "manual") => createSnapshotInternal(cardId, reason),
    list: (cardId) => storage.listSnapshots(cardId),
    async rollback(cardId, snapId) {
      const [current, snap] = await Promise.all([readFullCard(cardId), storage.getSnapshot(snapId)]);
      if (!current || !snap || snap.cardId !== cardId) throw new Error("Snapshot not found");
      return commitInternal(cardId, current.rev, snap.data, {
        reason: `rollback:${snapId}`,
        avatarHash: snap.avatarHash,
        skipSnapshot: true,
      });
    },
    async importLegacy(cardId, legacySnap) {
      const snap = {
        id: makeId("snap_legacy"),
        cardId,
        rev: 0,
        reason: legacySnap.reason || "legacy",
        avatarHash: "",
        data: legacySnap.data || legacySnap,
        createdAt: legacySnap.ts || Date.now(),
      };
      return storage.putSnapshot(snap);
    },
  });

  const ai = Object.freeze({
    async invoke(req) {
      if (!aiDriver) throw new Error("AI driver not configured");
      scheduler.setBackgroundPaused(true);
      try {
        return await aiDriver(req, { getSecret: (k) => vault.getInternal(k) });
      } finally {
        scheduler.setBackgroundPaused(false);
      }
    },
  });

  const kv = Object.freeze({
    get: (ns, key) => storage.kvGet(ns, key),
    set: (ns, key, val) => storage.kvSet(ns, key, val),
    delete: (ns, key) => storage.kvDelete(ns, key),
  });

  const rphubSource = createRphubSourceIndex({ kv });
  const workspaces = createWorkspaceNamespaceStore({ kv });
  const skills = createMarkdownSkillsStore({ kv });

  return Object.freeze({
    blobs,
    cards,
    patch,
    worldbook,
    verify,
    rphubSource,
    workspaces,
    skills,
    snapshots,
    ai,
    kv,
    vault: Object.freeze({
      set: vault.set,
      delete: vault.delete,
      has: vault.has,
      keys: vault.keys,
      clear: vault.clear,
    }),
    scheduler,
    events: bus,
    quarantine: Object.freeze({ list: (cardId) => storage.listQuarantine(cardId) }),
  });
}
