import { buildCardData } from "../kernel/compat/card.js";
import { findTextChunks, rewriteTextChunks } from "./png-chunks.js";

const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];

export function isPngBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < PNG_MAGIC.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) if (bytes[i] !== PNG_MAGIC[i]) return false;
  return true;
}

export async function ensurePngBytes(bytes, mimeType = "") {
  const u8 = bytes instanceof Uint8Array ? bytes : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!u8 || u8.length < 8) throw new Error("无效的图片数据，无法转换为标准 PNG");
  if (isPngBytes(u8)) return u8;
  if (typeof document === "undefined" || typeof Blob === "undefined") {
    throw new Error("当前头像不是标准 PNG 格式，且当前运行环境不支持浏览器 Canvas 自动转码，请先转换为 PNG 后重试");
  }
  const blob = new Blob([u8], { type: mimeType || "application/octet-stream" });
  let source = null;
  let objectUrl = "";
  try {
    if (typeof createImageBitmap === "function") {
      source = await createImageBitmap(blob);
    } else if (typeof Image !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      objectUrl = URL.createObjectURL(blob);
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("无法解码该图片格式，请上传有效的 PNG/JPEG/WebP 图片"));
        img.src = objectUrl;
      });
    } else {
      throw new Error("当前浏览器环境不支持图片解码，无法将非 PNG 头像转为 PNG");
    }
    const width = source.width || source.naturalWidth || 0;
    const height = source.height || source.naturalHeight || 0;
    if (!width || !height) throw new Error("图片尺寸无效，无法转换为 PNG");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) throw new Error("Canvas 2D 上下文不可用，无法转换图片为 PNG");
    ctx.drawImage(source, 0, 0);
    const pngBlob = await new Promise((resolve, reject) => {
      if (typeof canvas.toBlob !== "function") {
        reject(new Error("当前环境不支持 Canvas.toBlob，无法导出 PNG"));
        return;
      }
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Canvas 转码 PNG 失败"))), "image/png");
    });
    const out = new Uint8Array(await pngBlob.arrayBuffer());
    if (!isPngBytes(out)) throw new Error("图片转码后未生成有效 PNG 头");
    return out;
  } finally {
    if (source && typeof source.close === "function") { try { source.close(); } catch {} }
    if (objectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try { URL.revokeObjectURL(objectUrl); } catch {}
    }
  }
}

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

function parseCharaPayload(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try { return JSON.parse(trimmed); } catch {}
    return decodeCharaBase64ToJson(trimmed);
  }
  try { return decodeCharaBase64ToJson(trimmed); } catch {}
  return JSON.parse(trimmed);
}

const CARD_KEYS = ["ccv3", "chara", "character", "roleplayhubcard", "rp_hub_card", "rp_hub_lock"];

export function extractCharaDataFromPng(bytes) {
  const found = findTextChunks(bytes, CARD_KEYS, { caseInsensitive: true });
  for (const key of CARD_KEYS) {
    if (!found[key]) continue;
    try {
      const parsed = parseCharaPayload(found[key]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return null;
}

export function injectCharaDataIntoPng(bytes, cardData, options = {}) {
  if (options?.rphubOnlyLock) {
    const setITxt = { RoleplayHubCard: JSON.stringify(cardData) };
    const credit = String(options.credit || "").trim();
    if (credit) setITxt.rp_hub_credit = credit;
    return rewriteTextChunks(bytes, {
      setITxt,
      remove: CARD_KEYS,
      caseInsensitive: true,
    });
  }
  const b64 = encodeCharaJsonToBase64(cardData);
  return cardData?.spec === "chara_card_v3"
    ? rewriteTextChunks(bytes, { set: { chara: b64, ccv3: b64 }, remove: ["roleplayhubcard", "rp_hub_card", "rp_hub_lock"], caseInsensitive: true })
    : rewriteTextChunks(bytes, { set: { chara: b64 }, remove: ["ccv3", "roleplayhubcard", "rp_hub_card", "rp_hub_lock"], caseInsensitive: true });
}

export const injectCharacterIntoPng = (bytes, c, options = {}) => injectCharaDataIntoPng(bytes, c?.spec && c?.data ? c : buildCardData(c), options);
