import { sha256Hex } from "../storage/dexie-schema.js";
// NAI Image Generation Local CAS Cache (IndexedDB blobs + SHA-256 request key + serialized index lock + true LRU eviction with star protection)


export async function computeNaiCacheKey(params = {}) {
  const canonical = JSON.stringify({
    mode: String(params.mode || "canary").toLowerCase(),
    model: String(params.model || "nai-diffusion-3").trim(),
    prompt: String(params.prompt || "").trim().replace(/\s+/g, " "),
    negativePrompt: String(params.negativePrompt || "").trim().replace(/\s+/g, " "),
    seed: String(params.seed ?? "").trim(),
    width: Number(params.width || 832),
    height: Number(params.height || 1216),
    steps: Number(params.steps || 28),
    scale: Number(params.scale || 5),
    ...(params.sampler ? { sampler: String(params.sampler) } : {}),
    ...(params.noise_schedule ? { noise_schedule: String(params.noise_schedule) } : {}),
    ...(params.cfg_rescale != null ? { cfg_rescale: Number(params.cfg_rescale) } : {}),
    ...(params.artist ? { artist: String(params.artist) } : {}),
  });
  return sha256Hex(canonical);
}

export function createNaiCache({ kernel, maxUnstarred = 80 }) {
  let indexLock = Promise.resolve();
  let accessSeq = 0;

  function withIndexLock(task) {
    const next = indexLock.catch(() => {}).then(task);
    indexLock = next.then(() => {}, () => {});
    return next;
  }

  async function loadIndex() {
    const list = await kernel.kv.get("media", "avatar_gallery");
    return Array.isArray(list) ? list : [];
  }

  async function saveIndex(list) {
    await kernel.kv.set("media", "avatar_gallery", list);
  }

  async function readBytes(item) {
    if (!item) return null;
    if (item.blobHash && kernel.blobs?.get) {
      const rec = await kernel.blobs.get(item.blobHash);
      if (rec?.data) {
        if (rec.data instanceof Uint8Array) return rec.data;
        if (typeof rec.data.arrayBuffer === "function") return new Uint8Array(await rec.data.arrayBuffer());
      }
      const fallback = await kernel.kv.get("blobs_cache", item.blobHash);
      if (Array.isArray(fallback)) return new Uint8Array(fallback);
    }
    if (item.dataUrl && item.dataUrl.startsWith("data:image")) {
      const bin = atob(item.dataUrl.split(",")[1] || "");
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return null;
  }

  function evictLru(list) {
    const starred = list.filter((x) => x.fav);
    const unstarred = list
      .filter((x) => !x.fav)
      .sort((a, b) =>
        (b.lastHitAt || b.createdAt || 0) - (a.lastHitAt || a.createdAt || 0) ||
        (b.accessSeq || 0) - (a.accessSeq || 0)
      );
    if (unstarred.length <= maxUnstarred) return list;
    const kept = new Set([...starred.map((x) => x.id), ...unstarred.slice(0, maxUnstarred).map((x) => x.id)]);
    return list.filter((x) => kept.has(x.id));
  }

  return Object.freeze({
    computeKey: computeNaiCacheKey,

    async lookup(params) {
      if (!params?.seed || String(params.seed).trim() === "" || String(params.seed) === "-1") return null;
      const cacheKey = await computeNaiCacheKey(params);
      return withIndexLock(async () => {
        const list = await loadIndex();
        const hitIdx = list.findIndex((x) => x.cacheKey === cacheKey);
        if (hitIdx < 0) return null;
        const hit = list[hitIdx];
        const bytes = await readBytes(hit);
        if (!bytes) return null;
        hit.lastHitAt = Date.now();
        hit.accessSeq = ++accessSeq;
        hit.hits = (hit.hits || 0) + 1;
        // Move hit to front so list order always matches recency even within the same ms
        if (hitIdx > 0) {
          list.splice(hitIdx, 1);
          list.unshift(hit);
        }
        await saveIndex(list);
        return { hit: true, item: hit, bytes };
      });
    },

    async put({ bytes, mime = "image/png", cardId = "", cardName = "未命名", source = "nai-cache", fav = false, params = {} }) {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const blobRes = await kernel.blobs.put(u8, mime);
      const hasValidSeed = params?.seed !== undefined && params?.seed !== null && String(params.seed).trim() !== "" && String(params.seed).trim() !== "-1";
      const cacheKey = (params?.prompt && hasValidSeed) ? await computeNaiCacheKey(params) : "";
      return withIndexLock(async () => {
        const list = await loadIndex();
        const existingIdx = list.findIndex((x) => (cacheKey ? x.cacheKey === cacheKey : (!x.cacheKey && x.blobHash === blobRes.hash && x.cardId === cardId)));
        const now = Date.now();
        const record = {
          id: existingIdx >= 0 ? list[existingIdx].id : `ah_${now}_${Math.random().toString(36).slice(2, 6)}`,
          blobHash: blobRes.hash,
          mime,
          size: u8.byteLength,
          cacheKey,
          cardId,
          cardName,
          source,
          prompt: String(params?.prompt || ""),
          negativePrompt: String(params?.negativePrompt || ""),
          seed: String(params?.seed ?? ""),
          model: String(params?.model || ""),
          width: Number(params?.width || 0),
          height: Number(params?.height || 0),
          steps: Number(params?.steps || 0),
          scale: Number(params?.scale || 0),
          fav: existingIdx >= 0 ? (list[existingIdx].fav || fav) : fav,
          hits: existingIdx >= 0 ? (list[existingIdx].hits || 0) : 0,
          createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : now,
          lastHitAt: now,
          accessSeq: ++accessSeq,
        };
        if (existingIdx >= 0) list.splice(existingIdx, 1);
        list.unshift(record);
        const trimmed = evictLru(list);
        await saveIndex(trimmed);
        return record;
      });
    },

    async list() {
      return withIndexLock(() => loadIndex());
    },

    async readBytes(item) {
      return readBytes(item);
    },

    async toggleFav(id) {
      return withIndexLock(async () => {
        const list = await loadIndex();
        const item = list.find((x) => x.id === id);
        if (item) {
          item.fav = !item.fav;
          await saveIndex(list);
        }
        return item;
      });
    },

    async remove(id) {
      return withIndexLock(async () => {
        const list = await loadIndex();
        await saveIndex(list.filter((x) => x.id !== id));
      });
    },

    async pruneUnstarred() {
      return withIndexLock(async () => {
        const list = await loadIndex();
        const kept = list.filter((x) => x.fav);
        const removed = list.length - kept.length;
        await saveIndex(kept);
        return removed;
      });
    },
  });
}
