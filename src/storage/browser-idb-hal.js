import { CW_DB_NAME, encodeCompositeKvKey, sha256Hex } from "./dexie-schema.js";

function openDb(dbName = CW_DB_NAME, onReset = null) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("meta")) {
        const s = db.createObjectStore("meta", { keyPath: "id" });
        s.createIndex("updatedAt", "updatedAt");
      }
      if (!db.objectStoreNames.contains("shards")) db.createObjectStore("shards", { keyPath: "id" });
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs", { keyPath: "hash" });
      if (!db.objectStoreNames.contains("snapshots")) {
        const s = db.createObjectStore("snapshots", { keyPath: "id" });
        s.createIndex("cardId", "cardId");
      }
      if (!db.objectStoreNames.contains("quarantine")) {
        const s = db.createObjectStore("quarantine", { keyPath: "id" });
        s.createIndex("cardId", "cardId");
      }
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv", { keyPath: "k" });
    };
    req.onsuccess = () => {
      const db = req.result;
      const reset = () => { if (typeof onReset === "function") onReset(); };
      db.onversionchange = () => { reset(); try { db.close(); } catch {} };
      db.onclose = reset;
      resolve(db);
    };
    req.onerror = () => {
      if (typeof onReset === "function") onReset();
      reject(req.error);
    };
  });
}

function reqP(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function createBrowserIdbHAL(dbName = CW_DB_NAME) {
  let dbPromise = null;
  const resetDb = () => { dbPromise = null; };
  const db = () => (dbPromise ||= openDb(dbName, resetDb));

  async function withStores(names, mode, fn) {
    const conn = await db();
    return new Promise((resolve, reject) => {
      const tx = conn.transaction(names, mode);
      let out;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      Promise.resolve()
        .then(() => fn(tx))
        .then((v) => { out = v; })
        .catch((err) => {
          try { tx.abort(); } catch {}
          fail(err);
        });
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(out);
      };
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error || new Error("IDB transaction aborted"));
    });
  }

  return Object.freeze({
    async listMeta() {
      const conn = await db();
      const all = await reqP(conn.transaction("meta", "readonly").objectStore("meta").getAll());
      return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },
    async getMeta(id) {
      const conn = await db();
      return (await reqP(conn.transaction("meta", "readonly").objectStore("meta").get(id))) || null;
    },
    async getShard(id) {
      const conn = await db();
      return (await reqP(conn.transaction("shards", "readonly").objectStore("shards").get(id))) || null;
    },
    async putCardAtomic(meta, shard) {
      return withStores(["meta", "shards"], "readwrite", (tx) => {
        tx.objectStore("meta").put(meta);
        tx.objectStore("shards").put(shard);
      });
    },
    async deleteCardAtomic(id) {
      return withStores(["meta", "shards", "snapshots", "quarantine"], "readwrite", async (tx) => {
        tx.objectStore("meta").delete(id);
        tx.objectStore("shards").delete(id);
        const snaps = await reqP(tx.objectStore("snapshots").index("cardId").getAll(id));
        for (const s of snaps) tx.objectStore("snapshots").delete(s.id);
        const qs = await reqP(tx.objectStore("quarantine").index("cardId").getAll(id));
        for (const q of qs) tx.objectStore("quarantine").delete(q.id);
      });
    },
    async putBlob(bytesOrBlob, mime = "application/octet-stream") {
      const bytes = bytesOrBlob instanceof Uint8Array
        ? bytesOrBlob
        : new Uint8Array(await bytesOrBlob.arrayBuffer());
      const hash = await sha256Hex(bytes);
      const existing = await this.getBlob(hash);
      if (!existing) {
        const blob = bytesOrBlob instanceof Blob ? bytesOrBlob : new Blob([bytes], { type: mime });
        await withStores(["blobs"], "readwrite", (tx) => {
          tx.objectStore("blobs").put({ hash, mime, size: bytes.byteLength, data: blob, createdAt: Date.now() });
        });
      }
      return { hash, size: bytes.byteLength, mime, deduplicated: !!existing };
    },
    async getBlob(hash) {
      const conn = await db();
      return (await reqP(conn.transaction("blobs", "readonly").objectStore("blobs").get(hash))) || null;
    },
    async putSnapshot(snap) {
      await withStores(["snapshots"], "readwrite", (tx) => tx.objectStore("snapshots").put(snap));
      return snap;
    },
    async listSnapshots(cardId) {
      const conn = await db();
      const all = await reqP(conn.transaction("snapshots", "readonly").objectStore("snapshots").index("cardId").getAll(cardId));
      return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.rev || 0) - (a.rev || 0));
    },
    async getSnapshot(id) {
      const conn = await db();
      return (await reqP(conn.transaction("snapshots", "readonly").objectStore("snapshots").get(id))) || null;
    },
    async putQuarantine(item) {
      await withStores(["quarantine"], "readwrite", (tx) => tx.objectStore("quarantine").put(item));
      return item;
    },
    async listQuarantine(cardId) {
      const conn = await db();
      const store = conn.transaction("quarantine", "readonly").objectStore("quarantine");
      return cardId ? reqP(store.index("cardId").getAll(cardId)) : reqP(store.getAll());
    },
    async kvGet(ns, key) {
      const conn = await db();
      const k = encodeCompositeKvKey(ns, key);
      const rec = await reqP(conn.transaction("kv", "readonly").objectStore("kv").get(k));
      return rec ? rec.value : undefined;
    },
    async kvSet(ns, key, value) {
      const k = encodeCompositeKvKey(ns, key);
      await withStores(["kv"], "readwrite", (tx) => tx.objectStore("kv").put({ k, ns, key, value, updatedAt: Date.now() }));
    },
    async kvDelete(ns, key) {
      const k = encodeCompositeKvKey(ns, key);
      await withStores(["kv"], "readwrite", (tx) => tx.objectStore("kv").delete(k));
    },
  });
}
