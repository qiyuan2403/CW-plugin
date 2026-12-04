// Fossil-style Reverse-Delta + Periodic Deflate-Raw Checkpoint Engine
// Guarantees: 1 atomic IDB tx per commit, O(1) HEAD reads, 0 orphan chunks on delete.

export const DELTA_CHECKPOINT_EVERY = 10;

const DEL_SENTINEL = "__CW_DEL__";
const SCALAR_DIFF_KEYS = [
  "name", "description", "personality", "scenario", "first_mes", "mes_example",
  "creator_notes", "system_prompt", "post_history_instructions", "avatar_prompt",
  "creator", "character_version", "talkativeness", "fav", "tags", "uiTemplates",
  "alternate_greetings", "group_only_greetings", "extensions", "depth_prompt",
];
const KNOWN_DIFF_SET = new Set([...SCALAR_DIFF_KEYS, "worldInfo", "regexScripts"]);

function jsonEq(a, b) {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function computeReverseDelta(prevData = {}, nextData = {}) {
  const fields = {}, wi = {}, rx = {};
  const keys = new Set([...Object.keys(prevData || {}), ...Object.keys(nextData || {})]);
  for (const k of keys) {
    if (k === "worldInfo" || k === "regexScripts") continue;
    const p = prevData[k], n = nextData[k];
    if (!jsonEq(p, n)) fields[k] = p === undefined ? DEL_SENTINEL : p;
  }
  const pWi = Array.isArray(prevData?.worldInfo) ? prevData.worldInfo : [];
  const nWi = Array.isArray(nextData?.worldInfo) ? nextData.worldInfo : [];
  const maxWi = Math.max(pWi.length, nWi.length);
  for (let i = 0; i < maxWi; i++) {
    if (!jsonEq(pWi[i], nWi[i])) wi[i] = pWi[i] === undefined ? DEL_SENTINEL : pWi[i];
  }
  const pRx = Array.isArray(prevData?.regexScripts) ? prevData.regexScripts : [];
  const nRx = Array.isArray(nextData?.regexScripts) ? nextData.regexScripts : [];
  const maxRx = Math.max(pRx.length, nRx.length);
  for (let i = 0; i < maxRx; i++) {
    if (!jsonEq(pRx[i], nRx[i])) rx[i] = pRx[i] === undefined ? DEL_SENTINEL : pRx[i];
  }
  return {
    v: 2,
    fields,
    wi,
    rx,
    wiLen: pWi.length,
    rxLen: pRx.length,
    hadWi: Object.prototype.hasOwnProperty.call(prevData || {}, "worldInfo"),
    hadRx: Object.prototype.hasOwnProperty.call(prevData || {}, "regexScripts"),
  };
}

export function applyReverseDelta(state = {}, delta) {
  if (!delta) return structuredClone(state);
  const out = structuredClone(state);
  for (const [k, v] of Object.entries(delta.fields || {})) {
    if (v === DEL_SENTINEL) delete out[k];
    else out[k] = structuredClone(v);
  }
  if (delta.hadWi || Object.keys(delta.wi || {}).length || (out.worldInfo?.length ?? 0) !== delta.wiLen) {
    const arr = (Array.isArray(out.worldInfo) ? out.worldInfo : []).slice(0, delta.wiLen);
    for (const [idxStr, v] of Object.entries(delta.wi || {})) {
      const i = Number(idxStr);
      if (i < delta.wiLen && v !== DEL_SENTINEL) arr[i] = structuredClone(v);
    }
    out.worldInfo = arr;
  }
  if (delta.hadRx || Object.keys(delta.rx || {}).length || (out.regexScripts?.length ?? 0) !== delta.rxLen) {
    const arr = (Array.isArray(out.regexScripts) ? out.regexScripts : []).slice(0, delta.rxLen);
    for (const [idxStr, v] of Object.entries(delta.rx || {})) {
      const i = Number(idxStr);
      if (i < delta.rxLen && v !== DEL_SENTINEL) arr[i] = structuredClone(v);
    }
    out.regexScripts = arr;
  }
  return out;
}

async function streamTransform(bytes, StreamCtor, format = "deflate-raw") {
  const ds = new StreamCtor(format);
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const reader = ds.readable.getReader();
  const parts = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

const COMPRESSION_FORMATS = ["deflate-raw", "deflate", "gzip"];

export async function compressJsonPayload(obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  if (typeof CompressionStream === "function") {
    for (const fmt of COMPRESSION_FORMATS) {
      try {
        const z = await streamTransform(raw, CompressionStream, fmt);
        return { enc: fmt, bytes: z, rawBytes: raw.byteLength };
      } catch {}
    }
  }
  return { enc: "raw", bytes: raw, rawBytes: raw.byteLength };
}

export async function decompressJsonPayload(payload) {
  if (!payload) return null;
  if (payload.enc === "json") return payload.value;
  const bytes = payload.bytes instanceof Uint8Array
    ? payload.bytes
    : new Uint8Array(payload.bytes?.buffer || payload.bytes || []);
  let plain = bytes;
  if (COMPRESSION_FORMATS.includes(payload.enc)) {
    if (typeof DecompressionStream !== "function") throw new Error("DecompressionStream unavailable");
    plain = await streamTransform(bytes, DecompressionStream, payload.enc);
  }
  return JSON.parse(new TextDecoder().decode(plain));
}

export async function buildDeltaSnapshot({ id, cardId, rev, reason = "auto", avatarHash = "", prevData = null, nextData, forceCheckpoint = false, seq = 0 }) {
  const isCheckpoint = forceCheckpoint || !prevData || (seq > 0 && seq % DELTA_CHECKPOINT_EVERY === 0);
  const deltaPayload = prevData ? await compressJsonPayload(computeReverseDelta(prevData, nextData)) : null;
  const checkpointPayload = isCheckpoint ? await compressJsonPayload(nextData) : null;
  return {
    id,
    cardId,
    rev,
    reason,
    avatarHash: avatarHash || "",
    createdAt: Date.now(),
    deltaV2: {
      v: 2,
      seq,
      kind: isCheckpoint ? "checkpoint" : "delta",
      delta: deltaPayload,
      checkpoint: checkpointPayload,
    },
  };
}

export async function sealDeltaSnapshot(snap, stateData) {
  if (!snap?.deltaV2 || snap.deltaV2.checkpoint) return snap;
  const checkpointPayload = await compressJsonPayload(stateData);
  return {
    ...snap,
    deltaV2: {
      ...snap.deltaV2,
      kind: "checkpoint",
      checkpoint: checkpointPayload,
    },
  };
}

export async function hydrateDeltaSnapshots(headData, rawSnapshotsDesc = []) {
  // rawSnapshotsDesc is sorted newest-first (as returned by storage.listSnapshots)
  const deltaItems = rawSnapshotsDesc.filter((s) => s?.deltaV2);
  if (!deltaItems.length) return new Map();

  // Sort delta chain oldest -> newest by seq (fallback rev, createdAt)
  const asc = deltaItems.slice().sort((a, b) =>
    (a.deltaV2.seq ?? 0) - (b.deltaV2.seq ?? 0) || (a.rev || 0) - (b.rev || 0) || (a.createdAt || 0) - (b.createdAt || 0)
  );
  const hydratedById = new Map();

  // Walk newest -> oldest so every delta is applied at most once (O(N) total)
  let curState = headData ? structuredClone(headData) : null;
  for (let i = asc.length - 1; i >= 0; i--) {
    const snap = asc[i];
    const d2 = snap.deltaV2;
    if (d2.checkpoint) {
      curState = await decompressJsonPayload(d2.checkpoint);
    } else if (curState === null) {
      // Fallback if headData wasn't supplied and latest isn't a checkpoint
      curState = {};
    }
    hydratedById.set(snap.id, structuredClone(curState));
    if (d2.delta) {
      const revDelta = await decompressJsonPayload(d2.delta);
      curState = applyReverseDelta(curState, revDelta);
    }
  }
  return hydratedById;
}

export function measureDeltaSnapshotBytes(snap) {
  if (!snap?.deltaV2) return JSON.stringify(snap).length;
  const d2 = snap.deltaV2;
  const deltaBytes = d2.delta?.bytes?.byteLength || 0;
  const cpBytes = d2.checkpoint?.bytes?.byteLength || 0;
  return 96 + deltaBytes + cpBytes;
}

export function diffCardStates(a = {}, b = {}) {
  const changedFields = [];
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    if (k === "worldInfo" || k === "regexScripts") continue;
    if (!jsonEq(a[k], b[k])) {
      changedFields.push(KNOWN_DIFF_SET.has(k) ? k : "__extras__");
    }
  }
  const deduped = [...new Set(changedFields)];
  let wiChanged = 0;
  const aWi = Array.isArray(a?.worldInfo) ? a.worldInfo : [];
  const bWi = Array.isArray(b?.worldInfo) ? b.worldInfo : [];
  for (let i = 0; i < Math.max(aWi.length, bWi.length); i++) {
    if (!jsonEq(aWi[i], bWi[i])) wiChanged++;
  }
  if (wiChanged > 0) deduped.push("worldInfo");

  let rxChanged = 0;
  const aRx = Array.isArray(a?.regexScripts) ? a.regexScripts : [];
  const bRx = Array.isArray(b?.regexScripts) ? b.regexScripts : [];
  for (let i = 0; i < Math.max(aRx.length, bRx.length); i++) {
    if (!jsonEq(aRx[i], bRx[i])) rxChanged++;
  }
  if (rxChanged > 0) deduped.push("regexScripts");

  return { same: deduped.length === 0, changedFields: deduped, wiChanged, rxChanged };
}
