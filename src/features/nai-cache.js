import { sha256Hex } from "../storage/dexie-schema.js";

export async function computeNaiCacheKey(params = {}) {
  const norm = (v) => String(v || "").trim().replace(/\s+/g, " ");
  return sha256Hex(JSON.stringify({
    mode: String(params.mode || "canary").toLowerCase(),
    model: String(params.model || "nai-diffusion-3").trim(),
    prompt: norm(params.prompt), negativePrompt: norm(params.negativePrompt),
    seed: String(params.seed ?? "").trim(),
    width: Number(params.width || 832), height: Number(params.height || 1216),
    steps: Number(params.steps || 28), scale: params.scale != null && params.scale !== "" ? Number(params.scale) : 5,
    ...(params.size ? { size: String(params.size) } : {}),
    ...(params.cfg != null && params.cfg !== "" ? { cfg: Number(params.cfg) } : {}),
    ...(params.sampler ? { sampler: String(params.sampler) } : {}),
    ...(params.noise_schedule ? { noise_schedule: String(params.noise_schedule) } : {}),
    ...(params.cfg_rescale != null ? { cfg_rescale: Number(params.cfg_rescale) } : {}),
    ...(params.artist ? { artist: String(params.artist) } : {}),
  }));
}

export function createNaiCache({ kernel, maxUnstarred = 80 }) {
  let indexLock = Promise.resolve(), accessSeq = 0;
  const withIndexLock = (task) => {
    const next = indexLock.catch(() => {}).then(task);
    indexLock = next.then(() => {}, () => {});
    return next;
  };
  const loadIndex = async () => { const l = await kernel.kv.get("media", "avatar_gallery"); return Array.isArray(l) ? l : []; };
  const saveIndex = (list) => kernel.kv.set("media", "avatar_gallery", list);

  async function readBytes(item) {
    if (!item) return null;
    if (item.blobHash && kernel.blobs?.get) {
      const rec = await kernel.blobs.get(item.blobHash);
      if (rec?.data) return rec.data instanceof Uint8Array ? rec.data : (typeof rec.data.arrayBuffer === "function" ? new Uint8Array(await rec.data.arrayBuffer()) : null);
      const fb = await kernel.kv.get("blobs_cache", item.blobHash);
      if (Array.isArray(fb)) return new Uint8Array(fb);
    }
    if (item.dataUrl?.startsWith("data:image")) return Uint8Array.from(atob(item.dataUrl.split(",")[1] || ""), (c) => c.charCodeAt(0));
    return null;
  }

  function evictLru(list) {
    const unstarred = list.filter((x) => !x.fav).sort((a, b) => (b.lastHitAt || b.createdAt || 0) - (a.lastHitAt || a.createdAt || 0) || (b.accessSeq || 0) - (a.accessSeq || 0));
    if (unstarred.length <= maxUnstarred) return list;
    const kept = new Set([...list.filter((x) => x.fav).map((x) => x.id), ...unstarred.slice(0, maxUnstarred).map((x) => x.id)]);
    return list.filter((x) => kept.has(x.id));
  }

  return Object.freeze({
    computeKey: computeNaiCacheKey,
    list: () => withIndexLock(loadIndex),
    readBytes,
    async lookup(params) {
      const seedStr = params?.seed == null ? "" : String(params.seed).trim();
      if (!seedStr || seedStr === "-1") return null;
      const cacheKey = await computeNaiCacheKey(params);
      return withIndexLock(async () => {
        const list = await loadIndex(), hitIdx = list.findIndex((x) => x.cacheKey === cacheKey);
        if (hitIdx < 0) return null;
        const hit = list[hitIdx], bytes = await readBytes(hit);
        if (!bytes) return null;
        Object.assign(hit, { lastHitAt: Date.now(), accessSeq: ++accessSeq, hits: (hit.hits || 0) + 1 });
        if (hitIdx > 0) { list.splice(hitIdx, 1); list.unshift(hit); }
        await saveIndex(list);
        return { hit: true, item: hit, bytes };
      });
    },
    async put({ bytes, mime = "image/png", cardId = "", cardName = "未命名", source = "nai-cache", fav = false, params = {} }) {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const blobRes = await kernel.blobs.put(u8, mime);
      const s = String(params?.seed ?? "").trim();
      const cacheKey = (params?.prompt && s && s !== "-1") ? await computeNaiCacheKey(params) : "";
      return withIndexLock(async () => {
        const list = await loadIndex();
        const idx = list.findIndex((x) => (cacheKey ? x.cacheKey === cacheKey : (!x.cacheKey && x.blobHash === blobRes.hash && x.cardId === cardId)));
        const prev = idx >= 0 ? list[idx] : null, now = Date.now();
        const record = {
          id: prev ? prev.id : `ah_${now}_${Math.random().toString(36).slice(2, 6)}`,
          blobHash: blobRes.hash, mime, size: u8.byteLength, cacheKey, cardId, cardName, source,
          prompt: String(params?.prompt || ""), negativePrompt: String(params?.negativePrompt || ""),
          seed: String(params?.seed ?? ""), model: String(params?.model || ""),
          width: Number(params?.width || 0), height: Number(params?.height || 0),
          steps: Number(params?.steps || 0), scale: Number(params?.scale || 0),
          fav: prev ? (prev.fav || fav) : fav, hits: prev ? (prev.hits || 0) : 0,
          createdAt: prev ? prev.createdAt : now, lastHitAt: now, accessSeq: ++accessSeq,
        };
        if (idx >= 0) list.splice(idx, 1);
        list.unshift(record);
        await saveIndex(evictLru(list));
        return record;
      });
    },
    toggleFav: (id) => withIndexLock(async () => {
      const list = await loadIndex(), item = list.find((x) => x.id === id);
      if (item) { item.fav = !item.fav; await saveIndex(evictLru(list)); }
      return item;
    }),
    remove: (id) => withIndexLock(async () => saveIndex((await loadIndex()).filter((x) => x.id !== id))),
    pruneUnstarred: () => withIndexLock(async () => {
      const list = await loadIndex(), kept = list.filter((x) => x.fav);
      await saveIndex(kept);
      return list.length - kept.length;
    }),
  });
}
