export const CW_DB_NAME = "CW_OS_V2";

export const CW_DEXIE_SCHEMA_V1 = {
  meta: "id, name, updatedAt, rev, *tags",
  shards: "id, updatedAt",
  blobs: "hash, mime, size, createdAt",
  snapshots: "id, cardId, createdAt, rev",
  quarantine: "id, cardId, status, createdAt",
  kv: "[ns+key], ns",
};

/**
 * Collision-free, backwards-compatible KV composite key encoder.
 * Normal (ns, key) without "::" or leading NUL use legacy `${ns}::${key}` format;
 * any key/ns containing "::" or leading NUL is unambiguously encoded with a NUL-prefixed JSON tuple.
 */
export function encodeCompositeKvKey(ns, key) {
  const n = String(ns);
  const k = String(key);
  if (n.includes("::") || k.includes("::") || n.startsWith("\u0000")) {
    return `\u0000${JSON.stringify([n, k])}`;
  }
  return `${n}::${k}`;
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
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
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
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : new TextEncoder().encode(typeof input === "string" ? input : JSON.stringify(input));
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256PureJs(bytes);
}

export function createDexieStorageHAL(db) {
  return Object.freeze({
    async listMeta() {
      return db.meta.orderBy("updatedAt").reverse().toArray();
    },
    async getMeta(id) {
      return (await db.meta.get(id)) || null;
    },
    async getShard(id) {
      return (await db.shards.get(id)) || null;
    },
    async putCardAtomic(meta, shard) {
      return db.transaction("rw", db.meta, db.shards, async () => {
        await db.meta.put(meta);
        await db.shards.put(shard);
      });
    },
    async deleteCardAtomic(id) {
      return db.transaction("rw", db.meta, db.shards, db.snapshots, db.quarantine, async () => {
        await db.meta.delete(id);
        await db.shards.delete(id);
        await db.snapshots.where("cardId").equals(id).delete();
        await db.quarantine.where("cardId").equals(id).delete();
      });
    },
    async putBlob(bytesOrBlob, mime = "application/octet-stream") {
      const bytes = bytesOrBlob instanceof Uint8Array
        ? bytesOrBlob
        : new Uint8Array(await bytesOrBlob.arrayBuffer());
      const hash = await sha256Hex(bytes);
      const existing = await db.blobs.get(hash);
      if (!existing) {
        await db.blobs.put({
          hash,
          mime,
          size: bytes.byteLength,
          data: bytesOrBlob,
          createdAt: Date.now(),
        });
      }
      return { hash, size: bytes.byteLength, mime, deduplicated: !!existing };
    },
    async getBlob(hash) {
      return (await db.blobs.get(hash)) || null;
    },
    async putSnapshot(snap) {
      await db.snapshots.put(snap);
      return snap;
    },
    async listSnapshots(cardId) {
      const all = await db.snapshots.where("cardId").equals(cardId).toArray();
      return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.rev || 0) - (a.rev || 0));
    },
    async getSnapshot(id) {
      return (await db.snapshots.get(id)) || null;
    },
    async putQuarantine(item) {
      await db.quarantine.put(item);
      return item;
    },
    async listQuarantine(cardId) {
      return cardId
        ? db.quarantine.where("cardId").equals(cardId).toArray()
        : db.quarantine.toArray();
    },
    async kvGet(ns, key) {
      const rec = await db.kv.get([ns, key]);
      return rec ? rec.value : undefined;
    },
    async kvSet(ns, key, value) {
      await db.kv.put({ ns, key, value, updatedAt: Date.now() });
    },
    async kvDelete(ns, key) {
      await db.kv.delete([ns, key]);
    },
  });
}

export function createMemoryStorageHAL() {
  const meta = new Map();
  const shards = new Map();
  const blobs = new Map();
  const snapshots = new Map();
  const quarantine = new Map();
  const kv = new Map();

  return Object.freeze({
    async listMeta() {
      return Array.from(meta.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },
    async getMeta(id) {
      return meta.get(id) || null;
    },
    async getShard(id) {
      return shards.get(id) || null;
    },
    async putCardAtomic(m, s) {
      meta.set(m.id, structuredClone(m));
      shards.set(s.id, structuredClone(s));
    },
    async deleteCardAtomic(id) {
      meta.delete(id);
      shards.delete(id);
      for (const [sid, snap] of snapshots.entries()) {
        if (snap.cardId === id) snapshots.delete(sid);
      }
      for (const [qid, q] of quarantine.entries()) {
        if (q.cardId === id) quarantine.delete(qid);
      }
    },
    async putBlob(bytes, mime = "application/octet-stream") {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const hash = await sha256Hex(u8);
      const deduplicated = blobs.has(hash);
      if (!deduplicated) {
        blobs.set(hash, { hash, mime, size: u8.byteLength, data: u8, createdAt: Date.now() });
      }
      return { hash, size: u8.byteLength, mime, deduplicated };
    },
    async getBlob(hash) {
      return blobs.get(hash) || null;
    },
    async putSnapshot(snap) {
      snapshots.set(snap.id, structuredClone(snap));
      return snap;
    },
    async listSnapshots(cardId) {
      return Array.from(snapshots.values())
        .filter((s) => s.cardId === cardId)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.rev || 0) - (a.rev || 0));
    },
    async getSnapshot(id) {
      return snapshots.get(id) || null;
    },
    async putQuarantine(item) {
      quarantine.set(item.id, structuredClone(item));
      return item;
    },
    async listQuarantine(cardId) {
      const all = Array.from(quarantine.values());
      return cardId ? all.filter((q) => q.cardId === cardId) : all;
    },
    async kvGet(ns, key) {
      return kv.get(encodeCompositeKvKey(ns, key));
    },
    async kvSet(ns, key, value) {
      kv.set(encodeCompositeKvKey(ns, key), structuredClone(value));
    },
    async kvDelete(ns, key) {
      kv.delete(encodeCompositeKvKey(ns, key));
    },
  });
}
