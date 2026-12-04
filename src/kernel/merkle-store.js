import { sha256Hex } from "../storage/dexie-schema.js";

const SCALAR_KEYS = [
  "name", "description", "personality", "scenario", "first_mes", "mes_example",
  "creator_notes", "system_prompt", "post_history_instructions", "avatar_prompt",
  "creator", "character_version", "talkativeness", "fav", "tags", "uiTemplates",
  "alternate_greetings", "group_only_greetings", "extensions", "depth_prompt",
];
const KNOWN_SET = new Set([...SCALAR_KEYS, "worldInfo", "regexScripts"]);

async function putObjectChunk(storage, val) {
  const raw = JSON.stringify(val === undefined ? null : val);
  const hash = (await sha256Hex(raw)).slice(0, 24);
  if (typeof storage.putChunk === "function") {
    await storage.putChunk(hash, raw);
  }
  return { hash, bytes: raw.length };
}

async function getObjectChunk(storage, hash) {
  if (!hash || typeof storage.getChunk !== "function") return undefined;
  const raw = await storage.getChunk(hash);
  return raw === undefined || raw === null ? undefined : JSON.parse(raw);
}

export async function writeMerkleManifest(storage, cardData = {}) {
  const fields = {};
  for (const k of SCALAR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(cardData, k)) {
      fields[k] = (await putObjectChunk(storage, cardData[k])).hash;
    }
  }
  const wiHashes = [];
  if (Array.isArray(cardData.worldInfo)) {
    for (const entry of cardData.worldInfo) {
      wiHashes.push((await putObjectChunk(storage, entry)).hash);
    }
  }
  const rxHashes = [];
  if (Array.isArray(cardData.regexScripts)) {
    for (const script of cardData.regexScripts) {
      rxHashes.push((await putObjectChunk(storage, script)).hash);
    }
  }
  const extras = {};
  let hasExtras = false;
  for (const k of Object.keys(cardData)) {
    if (!KNOWN_SET.has(k)) {
      extras[k] = cardData[k];
      hasExtras = true;
    }
  }
  const extraHash = hasExtras ? (await putObjectChunk(storage, extras)).hash : "";
  const body = { v: 1, fields, wiHashes, rxHashes, extraHash };
  const rootHash = (await sha256Hex(JSON.stringify(body))).slice(0, 24);
  return { ...body, rootHash };
}

export async function hydrateMerkleManifest(storage, manifest) {
  if (!manifest || manifest.v !== 1) return null;
  const out = {};
  for (const [k, h] of Object.entries(manifest.fields || {})) {
    const val = await getObjectChunk(storage, h);
    if (val !== undefined) out[k] = val;
  }
  const wi = [];
  for (const h of manifest.wiHashes || []) {
    const val = await getObjectChunk(storage, h);
    if (val !== undefined) wi.push(val);
  }
  out.worldInfo = wi;
  const rx = [];
  for (const h of manifest.rxHashes || []) {
    const val = await getObjectChunk(storage, h);
    if (val !== undefined) rx.push(val);
  }
  out.regexScripts = rx;
  if (manifest.extraHash) {
    const extras = await getObjectChunk(storage, manifest.extraHash);
    if (extras && typeof extras === "object") Object.assign(out, extras);
  }
  return out;
}

export function diffMerkleManifests(a, b) {
  if (!a || !b) return { same: false, changedFields: [], wiChanged: 0, rxChanged: 0 };
  if (a.rootHash && a.rootHash === b.rootHash) return { same: true, changedFields: [], wiChanged: 0, rxChanged: 0 };
  const changedFields = [];
  const keys = new Set([...Object.keys(a.fields || {}), ...Object.keys(b.fields || {})]);
  for (const k of keys) {
    if ((a.fields || {})[k] !== (b.fields || {})[k]) changedFields.push(k);
  }
  let wiChanged = 0;
  const aWi = a.wiHashes || [], bWi = b.wiHashes || [];
  const maxWi = Math.max(aWi.length, bWi.length);
  for (let i = 0; i < maxWi; i++) if (aWi[i] !== bWi[i]) wiChanged++;
  if (wiChanged > 0) changedFields.push("worldInfo");

  let rxChanged = 0;
  const aRx = a.rxHashes || [], bRx = b.rxHashes || [];
  const maxRx = Math.max(aRx.length, bRx.length);
  for (let i = 0; i < maxRx; i++) if (aRx[i] !== bRx[i]) rxChanged++;
  if (rxChanged > 0) changedFields.push("regexScripts");

  if ((a.extraHash || "") !== (b.extraHash || "")) changedFields.push("__extras__");
  return { same: changedFields.length === 0, changedFields, wiChanged, rxChanged };
}
