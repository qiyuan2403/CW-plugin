const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const textEncoder = new TextEncoder(), textDecoder = new TextDecoder();
let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

export function crc32(bytes) {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const readUint32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const writeUint32 = (b, o, v) => { b[o] = (v >>> 24) & 0xff; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff; };
const readType = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function assertPng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error("PNG bytes must be Uint8Array");
  if (bytes.length < PNG_SIGNATURE.length) throw new Error("PNG is too small");
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("Invalid PNG signature");
}

export function parsePngChunks(bytes, { skipCrc = false, zeroCopy = false } = {}) {
  assertPng(bytes);
  const chunks = [];
  for (let off = PNG_SIGNATURE.length; off + 12 <= bytes.length;) {
    const len = readUint32(bytes, off), typeOff = off + 4, dataOff = off + 8, crcOff = dataOff + len;
    if (crcOff + 4 > bytes.length) throw new Error("PNG chunk exceeds file length");
    const type = readType(bytes, typeOff), crc = readUint32(bytes, crcOff);
    chunks.push({
      type, crc, rawStart: off, rawEnd: crcOff + 4,
      data: zeroCopy ? bytes.subarray(dataOff, crcOff) : bytes.slice(dataOff, crcOff),
      validCrc: skipCrc ? true : crc === crc32(bytes.subarray(typeOff, crcOff)),
    });
    off = crcOff + 4;
    if (type === "IEND") break;
  }
  return chunks;
}

export function encodePngChunk(type, data = new Uint8Array()) {
  if (!/^[A-Za-z]{4}$/.test(type)) throw new Error(`Invalid PNG chunk type: ${type}`);
  const chunk = new Uint8Array(12 + data.length);
  writeUint32(chunk, 0, data.length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  writeUint32(chunk, 8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

export const encodePng = (chunks) => concatBytes([PNG_SIGNATURE, ...chunks.map((c) => encodePngChunk(c.type, c.data))]);

export function encodeTextChunk(keyword, text) {
  const kw = String(keyword || "");
  if (!kw || kw.includes("\u0000")) throw new Error("Invalid PNG tEXt keyword");
  const kwB = textEncoder.encode(kw), txtB = textEncoder.encode(text);
  const out = new Uint8Array(kwB.length + 1 + txtB.length);
  out.set(kwB, 0); out[kwB.length] = 0; out.set(txtB, kwB.length + 1);
  return out;
}

export function decodeTextChunk(data) {
  const zero = data.indexOf(0);
  return zero < 0 ? null : { keyword: textDecoder.decode(data.subarray(0, zero)), text: textDecoder.decode(data.subarray(zero + 1)) };
}

function decodeITxtChunk(sub) {
  const z1 = sub.indexOf(0);
  if (z1 <= 0 || z1 + 2 >= sub.length || sub[z1 + 1] !== 0) return null;
  const z2 = sub.indexOf(0, z1 + 3), z3 = z2 >= 0 ? sub.indexOf(0, z2 + 1) : -1;
  return z3 >= 0 ? { keyword: textDecoder.decode(sub.subarray(0, z1)), text: textDecoder.decode(sub.subarray(z3 + 1)) } : null;
}

function repairOrSliceChunk(bytes, off, typeOff, crcOff, end) {
  const actualCrc = crc32(bytes.subarray(typeOff, crcOff));
  if (readUint32(bytes, crcOff) === actualCrc) return bytes.subarray(off, end);
  const rep = bytes.slice(off, end);
  writeUint32(rep, rep.length - 4, actualCrc);
  return rep;
}

export function rewriteTextChunks(bytes, { set = {}, remove = [] } = {}) {
  assertPng(bytes);
  const removeSet = new Set(remove), setEntries = Object.entries(set);
  for (const [kw] of setEntries) removeSet.add(kw);
  const rawParts = [PNG_SIGNATURE];
  let iendPart = null;
  for (let off = PNG_SIGNATURE.length; off + 12 <= bytes.length;) {
    const len = readUint32(bytes, off), typeOff = off + 4, dataOff = off + 8, crcOff = dataOff + len, end = crcOff + 4;
    if (end > bytes.length) throw new Error("PNG chunk exceeds file length");
    const type = readType(bytes, typeOff);
    if (type === "IEND") { iendPart = repairOrSliceChunk(bytes, off, typeOff, crcOff, end); break; }
    let skip = false;
    if (type === "tEXt") skip = removeSet.has(decodeTextChunk(bytes.subarray(dataOff, crcOff))?.keyword);
    else if (type === "iTXt" || type === "zTXt") {
      const sub = bytes.subarray(dataOff, crcOff), z1 = sub.indexOf(0);
      if (z1 > 0) skip = removeSet.has(textDecoder.decode(sub.subarray(0, z1)));
    }
    if (!skip) rawParts.push(repairOrSliceChunk(bytes, off, typeOff, crcOff, end));
    off = end;
  }
  for (const [kw, txt] of setEntries) rawParts.push(encodePngChunk("tEXt", encodeTextChunk(kw, txt)));
  rawParts.push(iendPart || encodePngChunk("IEND", new Uint8Array()));
  return concatBytes(rawParts);
}

export function findTextChunks(bytes, keywords = []) {
  assertPng(bytes);
  const wanted = new Set(keywords), found = {};
  let remaining = wanted.size;
  if (!remaining) return found;
  for (let off = PNG_SIGNATURE.length; off + 12 <= bytes.length;) {
    const len = readUint32(bytes, off), typeOff = off + 4, dataOff = off + 8, crcOff = dataOff + len;
    if (crcOff + 4 > bytes.length) throw new Error("PNG chunk exceeds file length");
    const b0 = bytes[typeOff], b1 = bytes[typeOff + 1], b2 = bytes[typeOff + 2], b3 = bytes[typeOff + 3];
    const isText = b0 === 116 && b1 === 69 && b2 === 88 && b3 === 116;
    const isITxt = b0 === 105 && b1 === 84 && b2 === 88 && b3 === 116;
    if (isText || isITxt) {
      const sub = bytes.subarray(dataOff, crcOff);
      const decoded = isText ? decodeTextChunk(sub) : decodeITxtChunk(sub);
      if (decoded && wanted.has(decoded.keyword) && found[decoded.keyword] === undefined && readUint32(bytes, crcOff) === crc32(bytes.subarray(typeOff, crcOff))) {
        found[decoded.keyword] = decoded.text;
        if (--remaining === 0) break;
      }
    } else if (b0 === 73 && b1 === 69 && b2 === 78 && b3 === 68) break;
    off = crcOff + 4;
  }
  return found;
}

export const upsertTextChunk = (bytes, keyword, text) => rewriteTextChunks(bytes, { set: { [keyword]: text } });
export const removeTextChunk = (bytes, keyword) => rewriteTextChunks(bytes, { remove: [keyword] });
export const findTextChunk = (bytes, keyword) => findTextChunks(bytes, [keyword])[keyword] || "";
