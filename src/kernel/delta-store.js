// Plain UTF-8 JSON Forward-Delta + Periodic Base Snapshot Engine (v3)
// Guarantees:
// 1. 1 atomic IDB tx per commit, O(1) HEAD reads, 0 orphan chunks on card delete.
// 2. 0 seal cost on ordinary non-snapshot edits (HEAD diverges freely without touching snapshots).
// 3. 100% human-readable UTF-8 JSON (no binary stream corruption risk) + O(<=10) targeted single-snapshot rollback.
// 4. Full read compatibility with legacy v2 compressed reverse-delta snapshots.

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

export function computeForwardDelta(prevData = {}, nextData = {}) {
  const fields = {}, wi = {}, rx = {};
  const keys = new Set([...Object.keys(prevData || {}), ...Object.keys(nextData || {})]);
  for (const k of keys) {
    if (k === "worldInfo" || k === "regexScripts") continue;
    const p = prevData[k], n = nextData[k];
    if (!jsonEq(p, n)) fields[k] = n === undefined ? DEL_SENTINEL : structuredClone(n);
  }
  const pWi = Array.isArray(prevData?.worldInfo) ? prevData.worldInfo : [];
  const nWi = Array.isArray(nextData?.worldInfo) ? nextData.worldInfo : [];
  const maxWi = Math.max(pWi.length, nWi.length);
  for (let i = 0; i < maxWi; i++) {
    if (!jsonEq(pWi[i], nWi[i])) wi[i] = nWi[i] === undefined ? DEL_SENTINEL : structuredClone(nWi[i]);
  }
  const pRx = Array.isArray(prevData?.regexScripts) ? prevData.regexScripts : [];
  const nRx = Array.isArray(nextData?.regexScripts) ? nextData.regexScripts : [];
  const maxRx = Math.max(pRx.length, nRx.length);
  for (let i = 0; i < maxRx; i++) {
    if (!jsonEq(pRx[i], nRx[i])) rx[i] = nRx[i] === undefined ? DEL_SENTINEL : structuredClone(nRx[i]);
  }
  return {
    v: 3,
    fields,
    wi,
    rx,
    wiLen: nWi.length,
    rxLen: nRx.length,
    hasWi: Object.prototype.hasOwnProperty.call(nextData || {}, "worldInfo"),
    hasRx: Object.prototype.hasOwnProperty.call(nextData || {}, "regexScripts"),
  };
}

export function applyForwardDelta(baseState = {}, delta) {
  if (!delta) return structuredClone(baseState);
  const out = { ...baseState };
  for (const [k, v] of Object.entries(delta.fields || {})) {
    if (v === DEL_SENTINEL) delete out[k];
    else out[k] = structuredClone(v);
  }
  if (delta.hasWi || Object.keys(delta.wi || {}).length || (out.worldInfo?.length ?? 0) !== delta.wiLen) {
    const srcWi = Array.isArray(out.worldInfo) ? out.worldInfo : [];
    const arr = srcWi.slice(0, delta.wiLen);
    for (const [idxStr, v] of Object.entries(delta.wi || {})) {
      const i = Number(idxStr);
      if (i < delta.wiLen && v !== DEL_SENTINEL) arr[i] = structuredClone(v);
    }
    out.worldInfo = arr;
  } else if (!delta.hasWi) {
    delete out.worldInfo;
  }
  if (delta.hasRx || Object.keys(delta.rx || {}).length || (out.regexScripts?.length ?? 0) !== delta.rxLen) {
    const srcRx = Array.isArray(out.regexScripts) ? out.regexScripts : [];
    const arr = srcRx.slice(0, delta.rxLen);
    for (const [idxStr, v] of Object.entries(delta.rx || {})) {
      const i = Number(idxStr);
      if (i < delta.rxLen && v !== DEL_SENTINEL) arr[i] = structuredClone(v);
    }
    out.regexScripts = arr;
  } else if (!delta.hasRx) {
    delete out.regexScripts;
  }
  return out;
}

// Legacy v2 reverse-delta helpers preserved for lossless backward compatibility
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
  for (let i = 0; i < Math.max(pWi.length, nWi.length); i++) {
    if (!jsonEq(pWi[i], nWi[i])) wi[i] = pWi[i] === undefined ? DEL_SENTINEL : pWi[i];
  }
  const pRx = Array.isArray(prevData?.regexScripts) ? prevData.regexScripts : [];
  const nRx = Array.isArray(nextData?.regexScripts) ? nextData.regexScripts : [];
  for (let i = 0; i < Math.max(pRx.length, nRx.length); i++) {
    if (!jsonEq(pRx[i], nRx[i])) rx[i] = pRx[i] === undefined ? DEL_SENTINEL : pRx[i];
  }
  return {
    v: 2, fields, wi, rx, wiLen: pWi.length, rxLen: pRx.length,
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

export function buildForwardSnapshot({ id, cardId, rev, reason = "auto", avatarHash = "", prevSnapData = null, nextData, forceBase = false, seq = 0 }) {
  const isBase = forceBase || !prevSnapData || (seq > 0 && seq % DELTA_CHECKPOINT_EVERY === 0);
  const basePayload = isBase ? structuredClone(nextData) : null;
  const forwardPayload = isBase ? null : computeForwardDelta(prevSnapData, nextData);
  const approxBytes = 96 + JSON.stringify(isBase ? basePayload : forwardPayload).length;
  return {
    id,
    cardId,
    rev,
    reason,
    avatarHash: avatarHash || "",
    createdAt: Date.now(),
    deltaV2: {
      v: 3,
      seq,
      kind: isBase ? "base" : "forward",
      base: basePayload,
      forward: forwardPayload,
      approxBytes,
    },
  };
}

function sortDeltaAsc(rawSnapshots = []) {
  return rawSnapshots.filter((s) => s?.deltaV2).slice().sort((a, b) =>
    (a.deltaV2.seq ?? 0) - (b.deltaV2.seq ?? 0) || (a.rev || 0) - (b.rev || 0) || (a.createdAt || 0) - (b.createdAt || 0)
  );
}

const cloneHydratedCard = (state) => {
  const c = { ...state };
  if (Array.isArray(c.worldInfo)) c.worldInfo = c.worldInfo.map((x) => (x && typeof x === "object" ? { ...x } : x));
  if (Array.isArray(c.regexScripts)) c.regexScripts = c.regexScripts.map((x) => (x && typeof x === "object" ? { ...x } : x));
  return c;
};

export async function hydrateSingleDeltaSnapshot(headData, rawSnapshotsDesc = [], targetSnapId) {
  const asc = sortDeltaAsc(rawSnapshotsDesc);
  const targetIdx = asc.findIndex((s) => s.id === targetSnapId);
  if (targetIdx < 0) return null;
  const targetMeta = asc[targetIdx].deltaV2;

  // Fast path for v3 forward-delta chains: walk forward ONLY from nearest preceding base (<= 9 plain JSON patches, 0 gunzip)
  if (targetMeta.v === 3) {
    let baseIdx = targetIdx;
    while (baseIdx >= 0 && !(asc[baseIdx].deltaV2.v === 3 && asc[baseIdx].deltaV2.kind === "base" && asc[baseIdx].deltaV2.base)) {
      baseIdx--;
    }
    if (baseIdx >= 0) {
      let state = structuredClone(asc[baseIdx].deltaV2.base);
      for (let i = baseIdx + 1; i <= targetIdx; i++) {
        const d = asc[i].deltaV2;
        if (d.v === 3 && d.base) state = structuredClone(d.base);
        else if (d.v === 3 && d.forward) state = applyForwardDelta(state, d.forward);
      }
      return structuredClone(state);
    }
  }

  // Legacy v2 reverse-delta targeted path: start from nearest checkpoint >= targetIdx (instead of decompressing entire history)
  let startIdx = -1;
  for (let i = targetIdx; i < asc.length; i++) {
    const d = asc[i].deltaV2;
    if ((d.v === 3 && d.base) || d.checkpoint) { startIdx = i; break; }
  }
  let curState = startIdx >= 0
    ? (asc[startIdx].deltaV2.v === 3 ? structuredClone(asc[startIdx].deltaV2.base) : await decompressJsonPayload(asc[startIdx].deltaV2.checkpoint))
    : (headData ? structuredClone(headData) : {});
  const from = startIdx >= 0 ? startIdx : asc.length - 1;
  for (let i = from; i > targetIdx; i--) {
    const prevD = asc[i].deltaV2;
    if (prevD.delta) {
      const revDelta = await decompressJsonPayload(prevD.delta);
      curState = applyReverseDelta(curState, revDelta);
    }
  }
  return structuredClone(curState);
}

export async function hydrateDeltaSnapshots(headData, rawSnapshotsDesc = []) {
  const asc = sortDeltaAsc(rawSnapshotsDesc);
  if (!asc.length) return new Map();
  const hydratedById = new Map();

  // First pass (reverse): resolve any legacy v2 segments
  const hasLegacyV2 = asc.some((s) => s.deltaV2?.v !== 3);
  if (hasLegacyV2) {
    let curRev = headData ? structuredClone(headData) : null;
    for (let i = asc.length - 1; i >= 0; i--) {
      const snap = asc[i], d2 = snap.deltaV2;
      if (d2.v === 3) {
        if (d2.base) curRev = structuredClone(d2.base);
        continue;
      }
      if (d2.checkpoint) curRev = await decompressJsonPayload(d2.checkpoint);
      else if (curRev === null) curRev = {};
      hydratedById.set(snap.id, structuredClone(curRev));
      if (d2.delta) curRev = applyReverseDelta(curRev, await decompressJsonPayload(d2.delta));
    }
  }

  // Second pass (forward): resolve all v3 forward-delta chains with structural sharing
  let curFwd = null;
  for (let i = 0; i < asc.length; i++) {
    const snap = asc[i], d = snap.deltaV2;
    if (d.v !== 3) {
      curFwd = hydratedById.get(snap.id) || curFwd;
      continue;
    }
    if (d.kind === "base" && d.base) {
      curFwd = structuredClone(d.base);
    } else if (d.forward) {
      curFwd = applyForwardDelta(curFwd || {}, d.forward);
    } else if (!curFwd) {
      curFwd = {};
    }
    hydratedById.set(snap.id, cloneHydratedCard(curFwd));
  }
  return hydratedById;
}

export function measureDeltaSnapshotBytes(snap) {
  if (!snap?.deltaV2) return JSON.stringify(snap).length;
  const d = snap.deltaV2;
  if (d.v === 3) {
    if (typeof d.approxBytes === "number") return d.approxBytes;
    return 96 + JSON.stringify(d.kind === "base" ? d.base : d.forward).length;
  }
  const deltaBytes = d.delta?.bytes?.byteLength || 0;
  const cpBytes = d.checkpoint?.bytes?.byteLength || 0;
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
