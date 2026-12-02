import { buildCardData } from "../kernel/compat/card.js";
import { findTextChunks, rewriteTextChunks } from "./png-chunks.js";

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    binary += String.fromCharCode(...u8.subarray(i, Math.min(i + CHUNK, u8.length)));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"));
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function encodeCharaJsonToBase64(cardData) {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(cardData)));
}

export function decodeCharaBase64ToJson(base64) {
  const text = new TextDecoder().decode(base64ToBytes(String(base64 || "").trim()));
  return JSON.parse(text);
}

export function extractCharaDataFromPng(bytes) {
  // Character Card V3 spec: prefer ccv3 chunk, fall back to V2 chara chunk (single-pass scan)
  const found = findTextChunks(bytes, ["ccv3", "chara"]);
  if (found.ccv3) {
    try { return decodeCharaBase64ToJson(found.ccv3); } catch {}
  }
  if (!found.chara) return null;
  return decodeCharaBase64ToJson(found.chara);
}

export function injectCharaDataIntoPng(bytes, cardData) {
  const b64 = encodeCharaJsonToBase64(cardData);
  if (cardData?.spec === "chara_card_v3") {
    return rewriteTextChunks(bytes, { set: { chara: b64, ccv3: b64 } });
  }
  return rewriteTextChunks(bytes, { set: { chara: b64 }, remove: ["ccv3"] });
}

export function injectCharacterIntoPng(bytes, character) {
  const payload = character?.spec && character?.data ? character : buildCardData(character);
  return injectCharaDataIntoPng(bytes, payload);
}
