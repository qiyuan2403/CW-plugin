export const CW_DB_NAME = "CW_OS_V2";
export const CW_DEXIE_SCHEMA_V1 = {
  meta: "id, name, updatedAt, rev, *tags",
  shards: "id, updatedAt",
  blobs: "hash, mime, size, createdAt",
  snapshots: "id, cardId, createdAt, rev",
  quarantine: "id, cardId, status, createdAt",
  kv: "[ns+key], ns",
};

export function encodeCompositeKvKey(ns, key) {
  const n = String(ns), k = String(key);
  return (n.includes("::") || k.includes("::") || n.endsWith(":") || k.startsWith(":") || n.startsWith("\u0000"))
    ? `\u0000${JSON.stringify([n, k])}`
    : `${n}::${k}`;
}

export function createDexieDatabase(DexieClass, dbName = CW_DB_NAME) {
  const db = new DexieClass(dbName);
  db.version(1).stores(CW_DEXIE_SCHEMA_V1);
  return db;
}

const SHA256_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);

function sha256PureJs(bytes) {
  const bitLen = bytes.length * 8, padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen), view = new DataView(buf.buffer), w = new Uint32Array(64);
  buf.set(bytes); buf[bytes.length] = 0x80;
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(typeof input === "string" ? input : JSON.stringify(input));
  if (globalThis.crypto?.subtle) {
    return Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256PureJs(bytes);
}

const sortSnaps = (arr) => arr.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.rev || 0) - (a.rev || 0) || (b.deltaV2?.seq ?? -1) - (a.deltaV2?.seq ?? -1));
const sortMetas = (arr) => arr.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || (b.rev || 0) - (a.rev || 0) || String(a.id).localeCompare(String(b.id)));

export function createDexieStorageHAL(db) {
  return Object.freeze({
    listMeta: async () => sortMetas(await db.meta.toArray()),
    getMeta: async (id) => (await db.meta.get(id)) || null,
    getShard: async (id) => (await db.shards.get(id)) || null,
    putCardAtomic: (meta, shard) => db.transaction("rw", db.meta, db.shards, async () => { await db.meta.put(meta); await db.shards.put(shard); }),
    putCardWithSnapshotAtomic: (meta, shard, snap) => db.transaction("rw", db.meta, db.shards, db.snapshots, async () => { await db.meta.put(meta); await db.shards.put(shard); if (snap) await db.snapshots.put(snap); }),
    deleteCardAtomic: (id) => db.transaction("rw", db.meta, db.shards, db.snapshots, db.quarantine, async () => {
      await db.meta.delete(id); await db.shards.delete(id);
      await db.snapshots.where("cardId").equals(id).delete();
      await db.quarantine.where("cardId").equals(id).delete();
    }),
    async putBlob(bytesOrBlob, mime = "application/octet-stream") {
      const bytes = bytesOrBlob instanceof Uint8Array ? new Uint8Array(bytesOrBlob) : new Uint8Array(await bytesOrBlob.arrayBuffer());
      const hash = await sha256Hex(bytes), existing = await db.blobs.get(hash);
      const storedData = bytesOrBlob instanceof Uint8Array ? bytes : bytesOrBlob;
      if (!existing) await db.blobs.put({ hash, mime, size: bytes.byteLength, data: storedData, createdAt: Date.now() });
      return { hash, size: bytes.byteLength, mime, deduplicated: !!existing };
    },
    getBlob: async (hash) => (await db.blobs.get(hash)) || null,
    putSnapshot: async (snap) => { await db.snapshots.put(snap); return snap; },
    listSnapshots: async (cardId) => sortSnaps(await db.snapshots.where("cardId").equals(cardId).toArray()),
    getLatestSnapshot: async (cardId) => sortSnaps(await db.snapshots.where("cardId").equals(cardId).toArray())[0] || null,
    getSnapshot: async (id) => (await db.snapshots.get(id)) || null,
    putQuarantine: async (item) => { await db.quarantine.put(item); return item; },
    listQuarantine: (cardId) => cardId ? db.quarantine.where("cardId").equals(cardId).toArray() : db.quarantine.toArray(),
    kvGet: async (ns, key) => (await db.kv.get([String(ns), String(key)]))?.value,
    kvSet: async (ns, key, value) => { await db.kv.put({ ns: String(ns), key: String(key), value, updatedAt: Date.now() }); },
    kvDelete: async (ns, key) => { await db.kv.delete([String(ns), String(key)]); },
  });
}

export function createMemoryStorageHAL() {
  const meta = new Map(), shards = new Map(), blobs = new Map(), chunks = new Map(), snapshots = new Map(), quarantine = new Map(), kv = new Map();
  const cloneVal = (v) => (v === undefined ? undefined : structuredClone(v));
  return Object.freeze({
    listMeta: async () => sortMetas([...meta.values()]).map(cloneVal),
    getMeta: async (id) => (meta.has(id) ? cloneVal(meta.get(id)) : null),
    getShard: async (id) => (shards.has(id) ? cloneVal(shards.get(id)) : null),
    putCardAtomic: async (m, s) => {
      const cm = cloneVal(m), cs = cloneVal(s);
      meta.set(cm.id, cm); shards.set(cs.id, cs);
    },
    putCardWithSnapshotAtomic: async (m, s, snap) => {
      const cm = cloneVal(m), cs = cloneVal(s);
      meta.set(cm.id, cm); shards.set(cs.id, cs);
      if (snap) snapshots.set(snap.id, cloneVal(snap));
    },
    deleteCardAtomic: async (id) => {
      meta.delete(id); shards.delete(id);
      for (const [sid, s] of snapshots) if (s.cardId === id) snapshots.delete(sid);
      for (const [qid, q] of quarantine) if (q.cardId === id) quarantine.delete(qid);
    },
    async putBlob(bytes, mime = "application/octet-stream") {
      const u8 = bytes instanceof Uint8Array
        ? new Uint8Array(bytes)
        : (typeof bytes?.arrayBuffer === "function" ? new Uint8Array(await bytes.arrayBuffer()) : new Uint8Array(bytes));
      const hash = await sha256Hex(u8), deduplicated = blobs.has(hash);
      if (!deduplicated) blobs.set(hash, { hash, mime, size: u8.byteLength, data: u8, createdAt: Date.now() });
      return { hash, size: u8.byteLength, mime, deduplicated };
    },
    getBlob: async (hash) => {
      const b = blobs.get(hash);
      return b ? { ...b, data: new Uint8Array(b.data) } : null;
    },
    async putChunk(hash, raw) {
      const deduplicated = chunks.has(hash);
      if (!deduplicated) chunks.set(hash, String(raw));
      return { hash, deduplicated };
    },
    getChunk: async (hash) => chunks.get(hash),
    chunkStats: () => {
      let bytes = 0;
      for (const v of chunks.values()) bytes += v.length;
      return { count: chunks.size, bytes };
    },
    putSnapshot: async (snap) => { snapshots.set(snap.id, cloneVal(snap)); return cloneVal(snap); },
    listSnapshots: async (cardId) => sortSnaps([...snapshots.values()].filter((s) => s.cardId === cardId)).map(cloneVal),
    getLatestSnapshot: async (cardId) => {
      let best = null;
      for (const s of snapshots.values()) {
        if (s.cardId !== cardId) continue;
        if (!best
          || (s.createdAt || 0) > (best.createdAt || 0)
          || ((s.createdAt || 0) === (best.createdAt || 0) && (s.rev || 0) > (best.rev || 0))
          || ((s.createdAt || 0) === (best.createdAt || 0) && (s.rev || 0) === (best.rev || 0) && (s.deltaV2?.seq ?? -1) > (best.deltaV2?.seq ?? -1))) {
          best = s;
        }
      }
      return best ? cloneVal(best) : null;
    },
    getSnapshot: async (id) => (snapshots.has(id) ? cloneVal(snapshots.get(id)) : null),
    putQuarantine: async (item) => { quarantine.set(item.id, cloneVal(item)); return cloneVal(item); },
    listQuarantine: async (cardId) => { const all = [...quarantine.values()]; return (cardId ? all.filter((q) => q.cardId === cardId) : all).map(cloneVal); },
    kvGet: async (ns, key) => cloneVal(kv.get(encodeCompositeKvKey(ns, key))),
    kvSet: async (ns, key, value) => { kv.set(encodeCompositeKvKey(ns, key), cloneVal(value)); },
    kvDelete: async (ns, key) => { kv.delete(encodeCompositeKvKey(ns, key)); },
  });
}
