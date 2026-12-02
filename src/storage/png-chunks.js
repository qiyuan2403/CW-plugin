const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

export function crc32(bytes) {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) c = table[(c ^ bytes[index]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readUint32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function writeUint32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) total += parts[i].length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

export function assertPng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error("PNG bytes must be Uint8Array");
  if (bytes.length < PNG_SIGNATURE.length) throw new Error("PNG is too small");
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) throw new Error("Invalid PNG signature");
  }
}

export function parsePngChunks(bytes, { skipCrc = false, zeroCopy = false } = {}) {
  assertPng(bytes);
  const chunks = [];
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const crcOffset = dataOffset + length;
    if (crcOffset + 4 > bytes.length) throw new Error("PNG chunk exceeds file length");
    const type = String.fromCharCode(
      bytes[typeOffset],
      bytes[typeOffset + 1],
      bytes[typeOffset + 2],
      bytes[typeOffset + 3]
    );
    const data = zeroCopy ? bytes.subarray(dataOffset, crcOffset) : bytes.slice(dataOffset, crcOffset);
    const crc = readUint32(bytes, crcOffset);
    const validCrc = skipCrc ? true : crc === crc32(bytes.subarray(typeOffset, crcOffset));
    chunks.push({ type, data, crc, validCrc, rawStart: offset, rawEnd: crcOffset + 4 });
    offset = crcOffset + 4;
    if (type === "IEND") break;
  }
  return chunks;
}

export function encodePngChunk(type, data = new Uint8Array()) {
  if (!/^[A-Za-z]{4}$/.test(type)) throw new Error(`Invalid PNG chunk type: ${type}`);
  const chunk = new Uint8Array(12 + data.length);
  writeUint32(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  writeUint32(chunk, 8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

export function encodePng(chunks) {
  const parts = [PNG_SIGNATURE];
  for (let i = 0; i < chunks.length; i += 1) {
    parts.push(encodePngChunk(chunks[i].type, chunks[i].data));
  }
  return concatBytes(parts);
}

export function encodeTextChunk(keyword, text) {
  const kw = String(keyword || "");
  if (!kw || kw.includes("\u0000")) throw new Error("Invalid PNG tEXt keyword");
  const kwBytes = textEncoder.encode(kw);
  const txtBytes = textEncoder.encode(text);
  const out = new Uint8Array(kwBytes.length + 1 + txtBytes.length);
  out.set(kwBytes, 0);
  out[kwBytes.length] = 0;
  out.set(txtBytes, kwBytes.length + 1);
  return out;
}

export function decodeTextChunk(data) {
  const zero = data.indexOf(0);
  if (zero < 0) return null;
  return {
    keyword: textDecoder.decode(data.subarray(0, zero)),
    text: textDecoder.decode(data.subarray(zero + 1)),
  };
}

/**
 * Single-pass zero-copy rewrite of tEXt chunks: preserves raw bytes of untouched chunks
 * (such as multi-MB IDAT chunks) without re-allocating or recomputing their CRC32.
 */
export function rewriteTextChunks(bytes, { set = {}, remove = [] } = {}) {
  assertPng(bytes);
  const removeSet = new Set(remove);
  const setEntries = Object.entries(set);
  for (const [kw] of setEntries) removeSet.add(kw);

  const rawParts = [PNG_SIGNATURE];
  let iendPart = null;
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const crcOffset = dataOffset + length;
    if (crcOffset + 4 > bytes.length) throw new Error("PNG chunk exceeds file length");
    const type = String.fromCharCode(
      bytes[typeOffset],
      bytes[typeOffset + 1],
      bytes[typeOffset + 2],
      bytes[typeOffset + 3]
    );
    const chunkEnd = crcOffset + 4;
    if (type === "IEND") {
      iendPart = bytes.subarray(offset, chunkEnd);
      break;
    }
    let skip = false;
    if (type === "tEXt") {
      const decoded = decodeTextChunk(bytes.subarray(dataOffset, crcOffset));
      if (decoded && removeSet.has(decoded.keyword)) skip = true;
    }
    if (!skip) {
      const storedCrc = readUint32(bytes, crcOffset);
      const actualCrc = crc32(bytes.subarray(typeOffset, crcOffset));
      if (storedCrc === actualCrc) {
        rawParts.push(bytes.subarray(offset, chunkEnd));
      } else {
        const repaired = bytes.slice(offset, chunkEnd);
        writeUint32(repaired, repaired.length - 4, actualCrc);
        rawParts.push(repaired);
      }
    }
    offset = chunkEnd;
  }
  for (const [kw, txt] of setEntries) {
    rawParts.push(encodePngChunk("tEXt", encodeTextChunk(kw, txt)));
  }
  rawParts.push(iendPart || encodePngChunk("IEND", new Uint8Array()));
  return concatBytes(rawParts);
}

/**
 * Single-pass scan for one or more tEXt chunk keywords without copying or CRC-checking non-tEXt chunks.
 */
export function findTextChunks(bytes, keywords = []) {
  assertPng(bytes);
  const wanted = new Set(keywords);
  const found = {};
  let remaining = wanted.size;
  if (remaining === 0) return found;
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const crcOffset = dataOffset + length;
    if (crcOffset + 4 > bytes.length) throw new Error("PNG chunk exceeds file length");
    const b0 = bytes[typeOffset], b1 = bytes[typeOffset + 1], b2 = bytes[typeOffset + 2], b3 = bytes[typeOffset + 3];
    // "tEXt" = 116, 69, 88, 116 | "iTXt" = 105, 84, 88, 116
    const isText = b0 === 116 && b1 === 69 && b2 === 88 && b3 === 116;
    const isITxt = b0 === 105 && b1 === 84 && b2 === 88 && b3 === 116;
    if (isText || isITxt) {
      let decoded = null;
      if (isText) {
        decoded = decodeTextChunk(bytes.subarray(dataOffset, crcOffset));
      } else {
        const sub = bytes.subarray(dataOffset, crcOffset);
        const z1 = sub.indexOf(0);
        if (z1 > 0 && z1 + 2 < sub.length && sub[z1 + 1] === 0) {
          const z2 = sub.indexOf(0, z1 + 3);
          const z3 = z2 >= 0 ? sub.indexOf(0, z2 + 1) : -1;
          if (z3 >= 0) {
            decoded = {
              keyword: textDecoder.decode(sub.subarray(0, z1)),
              text: textDecoder.decode(sub.subarray(z3 + 1)),
            };
          }
        }
      }
      if (decoded && wanted.has(decoded.keyword) && found[decoded.keyword] === undefined) {
        const storedCrc = readUint32(bytes, crcOffset);
        if (storedCrc === crc32(bytes.subarray(typeOffset, crcOffset))) {
          found[decoded.keyword] = decoded.text;
          remaining -= 1;
          if (remaining === 0) break;
        }
      }
    } else if (b0 === 73 && b1 === 69 && b2 === 78 && b3 === 68) {
      // "IEND"
      break;
    }
    offset = crcOffset + 4;
  }
  return found;
}

export function upsertTextChunk(bytes, keyword, text) {
  return rewriteTextChunks(bytes, { set: { [keyword]: text } });
}

export function removeTextChunk(bytes, keyword) {
  return rewriteTextChunks(bytes, { remove: [keyword] });
}

export function findTextChunk(bytes, keyword) {
  const res = findTextChunks(bytes, [keyword]);
  return res[keyword] || "";
}
