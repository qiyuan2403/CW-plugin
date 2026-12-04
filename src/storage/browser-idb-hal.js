import { CW_DB_NAME, encodeCompositeKvKey, sha256Hex } from "./dexie-schema.js";

function openDb(dbName = CW_DB_NAME, onReset = null) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 2);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      const tx = e.target.transaction;
      const ensure = (name, keyPath, idx) => {
        const s = db.objectStoreNames.contains(name)
          ? tx.objectStore(name)
          : db.createObjectStore(name, { keyPath });
        if (idx && !s.indexNames.contains(idx)) s.createIndex(idx, idx);
      };
      ensure("meta", "id", "updatedAt"); ensure("shards", "id"); ensure("blobs", "hash");
      ensure("snapshots", "id", "cardId"); ensure("quarantine", "id", "cardId"); ensure("kv", "k");
      ensure("chunks", "hash");
    };
    req.onblocked = () => { if (typeof onReset === "function") onReset(); reject(new Error("IDB_UPGRADE_BLOCKED: 请关闭同源其他标签页后重试")); };
    req.onsuccess = () => {
      const db = req.result, reset = () => { if (typeof onReset === "function") onReset(); };
      db.onversionchange = () => { reset(); try { db.close(); } catch {} };
      db.onclose = reset;
      resolve(db);
    };
    req.onerror = () => { if (typeof onReset === "function") onReset(); reject(req.error); };
  });
}

const reqP = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

const sortIdbSnaps = (list) => list.sort((a, b) =>
  (b.createdAt || 0) - (a.createdAt || 0)
  || (b.rev || 0) - (a.rev || 0)
  || (b.deltaV2?.seq ?? -1) - (a.deltaV2?.seq ?? -1)
);

export function createBrowserIdbHAL(dbName = CW_DB_NAME) {
  let dbPromise = null;
  const db = () => (dbPromise ||= openDb(dbName, () => { dbPromise = null; }));
  const roStore = async (name) => (await db()).transaction(name, "readonly").objectStore(name);
  const getOne = async (name, key) => (await reqP((await roStore(name)).get(key))) || null;

  async function withStores(names, mode, fn) {
    const conn = await db();
    return new Promise((resolve, reject) => {
      const tx = conn.transaction(names, mode);
      let out, settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      tx.oncomplete = () => { if (!settled) { settled = true; resolve(out); } };
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error || new Error("IDB transaction aborted"));
      try {
        const res = fn(tx);
        if (res && typeof res.then === "function") {
          res.then((v) => { out = v; }).catch((err) => { try { tx.abort(); } catch {} fail(err); });
        } else {
          out = res;
        }
      } catch (err) {
        try { tx.abort(); } catch {}
        fail(err);
      }
    });
  }

  return Object.freeze({
    listMeta: async () => (await reqP((await roStore("meta")).getAll())).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
    getMeta: (id) => getOne("meta", id),
    getShard: (id) => getOne("shards", id),
    putCardAtomic: (meta, shard) => withStores(["meta", "shards"], "readwrite", (tx) => { tx.objectStore("meta").put(meta); tx.objectStore("shards").put(shard); }),
    putCardWithSnapshotAtomic: (meta, shard, snap) => withStores(snap ? ["meta", "shards", "snapshots"] : ["meta", "shards"], "readwrite", (tx) => { tx.objectStore("meta").put(meta); tx.objectStore("shards").put(shard); if (snap) tx.objectStore("snapshots").put(snap); }),
    deleteCardAtomic: (id) => withStores(["meta", "shards", "snapshots", "quarantine"], "readwrite", (tx) => {
      tx.objectStore("meta").delete(id);
      tx.objectStore("shards").delete(id);
      const snapStore = tx.objectStore("snapshots");
      const snapReq = snapStore.index("cardId").getAllKeys(id);
      snapReq.onsuccess = () => { for (const key of snapReq.result || []) snapStore.delete(key); };
      const qStore = tx.objectStore("quarantine");
      const qReq = qStore.index("cardId").getAllKeys(id);
      qReq.onsuccess = () => { for (const key of qReq.result || []) qStore.delete(key); };
    }),
    async putBlob(bytesOrBlob, mime = "application/octet-stream") {
      const bytes = bytesOrBlob instanceof Uint8Array ? bytesOrBlob : new Uint8Array(await bytesOrBlob.arrayBuffer());
      const hash = await sha256Hex(bytes), existing = await getOne("blobs", hash);
      if (!existing) {
        const blob = bytesOrBlob instanceof Blob ? bytesOrBlob : new Blob([bytes], { type: mime });
        await withStores(["blobs"], "readwrite", (tx) => tx.objectStore("blobs").put({ hash, mime, size: bytes.byteLength, data: blob, createdAt: Date.now() }));
      }
      return { hash, size: bytes.byteLength, mime, deduplicated: !!existing };
    },
    getBlob: (hash) => getOne("blobs", hash),
    async putChunk(hash, raw) {
      const existing = await getOne("chunks", hash);
      if (!existing) await withStores(["chunks"], "readwrite", (tx) => tx.objectStore("chunks").put({ hash, raw, size: raw.length }));
      return { hash, deduplicated: !!existing };
    },
    getChunk: async (hash) => (await getOne("chunks", hash))?.raw,
    putSnapshot: async (snap) => { await withStores(["snapshots"], "readwrite", (tx) => tx.objectStore("snapshots").put(snap)); return snap; },
    listSnapshots: async (cardId) => sortIdbSnaps(await reqP((await roStore("snapshots")).index("cardId").getAll(cardId))),
    getLatestSnapshot: async (cardId) => {
      const list = sortIdbSnaps(await reqP((await roStore("snapshots")).index("cardId").getAll(cardId)));
      return list[0] || null;
    },
    getSnapshot: (id) => getOne("snapshots", id),
    putQuarantine: async (item) => { await withStores(["quarantine"], "readwrite", (tx) => tx.objectStore("quarantine").put(item)); return item; },
    listQuarantine: async (cardId) => { const s = await roStore("quarantine"); return cardId ? reqP(s.index("cardId").getAll(cardId)) : reqP(s.getAll()); },
    kvGet: async (ns, key) => (await reqP((await roStore("kv")).get(encodeCompositeKvKey(ns, key))))?.value,
    kvSet: async (ns, key, value) => { await withStores(["kv"], "readwrite", (tx) => tx.objectStore("kv").put({ k: encodeCompositeKvKey(ns, key), ns, key, value, updatedAt: Date.now() })); },
    kvDelete: async (ns, key) => { await withStores(["kv"], "readwrite", (tx) => tx.objectStore("kv").delete(encodeCompositeKvKey(ns, key))); },
  });
}
