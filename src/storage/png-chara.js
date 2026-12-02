import { buildCardData } from "../kernel/compat/card.js";
import { findTextChunks, rewriteTextChunks } from "./png-chunks.js";

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, Math.min(i + 0x8000, u8.length)));
  return btoa(bin);
}

function base64ToBytes(base64) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"));
  const bin = atob(base64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export const encodeCharaJsonToBase64 = (cardData) => bytesToBase64(new TextEncoder().encode(JSON.stringify(cardData)));
export const decodeCharaBase64ToJson = (base64) => JSON.parse(new TextDecoder().decode(base64ToBytes(String(base64 || "").trim())));

export function extractCharaDataFromPng(bytes) {
  const found = findTextChunks(bytes, ["ccv3", "chara"]);
  if (found.ccv3) { try { return decodeCharaBase64ToJson(found.ccv3); } catch {} }
  return found.chara ? decodeCharaBase64ToJson(found.chara) : null;
}

export function injectCharaDataIntoPng(bytes, cardData) {
  const b64 = encodeCharaJsonToBase64(cardData);
  return cardData?.spec === "chara_card_v3"
    ? rewriteTextChunks(bytes, { set: { chara: b64, ccv3: b64 } })
    : rewriteTextChunks(bytes, { set: { chara: b64 }, remove: ["ccv3"] });
}

export const injectCharacterIntoPng = (bytes, c) => injectCharaDataIntoPng(bytes, c?.spec && c?.data ? c : buildCardData(c));
