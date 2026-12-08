const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const textEncoder = new TextEncoder(), textDecoder = new TextDecoder();
let crcTable = null;

function encodeLatin1(str) {
  const s = String(str ?? "");
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function decodeLatin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
  }
  return out;
}

const DEFLATE_LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const DEFLATE_LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DEFLATE_DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEFLATE_DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DEFLATE_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_INFLATE_BYTES = 64 * 1024 * 1024;

function buildHuffmanTable(lengths) {
  const count = new Int32Array(16);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) count[lengths[i]]++;
  const offs = new Int32Array(16);
  let total = 0;
  for (let len = 1; len <= 15; len++) { offs[len] = total; total += count[len]; }
  const sym = new Int32Array(total);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len > 0) sym[offs[len]++] = i;
  }
  return { count, sym };
}

let fixedLitTable = null, fixedDistTable = null;
function getFixedTables() {
  if (!fixedLitTable) {
    const litLen = new Uint8Array(288);
    litLen.fill(8, 0, 144); litLen.fill(9, 144, 256); litLen.fill(7, 256, 280); litLen.fill(8, 280, 288);
    const distLen = new Uint8Array(32);
    distLen.fill(5);
    fixedLitTable = buildHuffmanTable(litLen);
    fixedDistTable = buildHuffmanTable(distLen);
  }
  return { lit: fixedLitTable, dist: fixedDistTable };
}

export function inflateRawSync(src) {
  let pos = 0, bitBuf = 0, bitCnt = 0;
  let out = new Uint8Array(Math.max(256, src.length * 2)), outLen = 0;

  const ensureOut = (need) => {
    if (outLen + need <= out.length) return;
    if (outLen + need > MAX_INFLATE_BYTES) throw new Error("Deflate output exceeds safety limit");
    let nextCap = out.length * 2;
    while (nextCap < outLen + need) nextCap *= 2;
    const grown = new Uint8Array(Math.min(nextCap, MAX_INFLATE_BYTES));
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  const readBits = (n) => {
    while (bitCnt < n) {
      if (pos >= src.length) throw new Error("Unexpected end of deflate stream");
      bitBuf |= src[pos++] << bitCnt;
      bitCnt += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };

  const decodeSym = (table) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= readBits(1);
      const c = table.count[len];
      if (code - c < first) return table.sym[index + (code - first)];
      index += c;
      first = (first + c) << 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman code in deflate stream");
  };

  let isFinal = 0;
  while (!isFinal) {
    isFinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0; bitCnt = 0;
      if (pos + 4 > src.length) throw new Error("Truncated stored deflate block");
      const len = src[pos] | (src[pos + 1] << 8);
      const nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen || pos + len > src.length) throw new Error("Corrupted stored deflate block");
      ensureOut(len);
      out.set(src.subarray(pos, pos + len), outLen);
      outLen += len;
      pos += len;
    } else if (btype === 1 || btype === 2) {
      let litTable, distTable;
      if (btype === 1) {
        const fixed = getFixedTables();
        litTable = fixed.lit; distTable = fixed.dist;
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLens[DEFLATE_CL_ORDER[i]] = readBits(3);
        const clTable = buildHuffmanTable(clLens);
        const allLens = new Uint8Array(hlit + hdist);
        for (let i = 0; i < allLens.length;) {
          const sym = decodeSym(clTable);
          if (sym < 16) {
            allLens[i++] = sym;
          } else {
            let rep = 0, val = 0;
            if (sym === 16) {
              if (i === 0) throw new Error("Invalid repeat code in deflate header");
              val = allLens[i - 1]; rep = readBits(2) + 3;
            } else if (sym === 17) {
              rep = readBits(3) + 3;
            } else if (sym === 18) {
              rep = readBits(7) + 11;
            }
            if (i + rep > allLens.length) throw new Error("Deflate code length overflow");
            while (rep--) allLens[i++] = val;
          }
        }
        litTable = buildHuffmanTable(allLens.subarray(0, hlit));
        distTable = buildHuffmanTable(allLens.subarray(hlit));
      }
      while (true) {
        const sym = decodeSym(litTable);
        if (sym < 256) {
          ensureOut(1);
          out[outLen++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lIdx = sym - 257;
          if (lIdx < 0 || lIdx >= DEFLATE_LEN_BASE.length) throw new Error("Invalid deflate length symbol");
          const length = DEFLATE_LEN_BASE[lIdx] + (DEFLATE_LEN_EXTRA[lIdx] ? readBits(DEFLATE_LEN_EXTRA[lIdx]) : 0);
          const dIdx = decodeSym(distTable);
          if (dIdx < 0 || dIdx >= DEFLATE_DIST_BASE.length) throw new Error("Invalid deflate distance symbol");
          const dist = DEFLATE_DIST_BASE[dIdx] + (DEFLATE_DIST_EXTRA[dIdx] ? readBits(DEFLATE_DIST_EXTRA[dIdx]) : 0);
          if (dist <= 0 || dist > outLen) throw new Error("Invalid deflate back-reference distance");
          ensureOut(length);
          let srcOff = outLen - dist;
          for (let k = 0; k < length; k++) out[outLen++] = out[srcOff++];
        }
      }
    } else {
      throw new Error("Invalid deflate block type");
    }
  }
  return out.subarray(0, outLen);
}

export function inflateZlibSync(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 6) throw new Error("Invalid zlib stream");
  const cmf = bytes[0], flg = bytes[1];
  if ((cmf & 0x0f) !== 8 || (cmf >>> 4) > 7 || (((cmf << 8) | flg) % 31) !== 0) {
    throw new Error("Invalid zlib header");
  }
  const offset = (flg & 0x20) ? 6 : 2;
  if (offset + 4 > bytes.length) throw new Error("Truncated zlib stream");
  return inflateRawSync(bytes.subarray(offset, bytes.length - 4));
}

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
  const kwB = encodeLatin1(kw), txtB = encodeLatin1(text);
  const out = new Uint8Array(kwB.length + 1 + txtB.length);
  out.set(kwB, 0); out[kwB.length] = 0; out.set(txtB, kwB.length + 1);
  return out;
}

export function encodeITxtChunk(keyword, text) {
  const kw = String(keyword || "");
  if (!kw || kw.includes("\u0000")) throw new Error("Invalid PNG iTXt keyword");
  const kwB = encodeLatin1(kw), txtB = textEncoder.encode(String(text ?? ""));
  const out = new Uint8Array(kwB.length + 5 + txtB.length);
  out.set(kwB, 0);
  // 5 zero bytes: NUL after keyword, compression_flag(0), compression_method(0), NUL after lang, NUL after translated_keyword
  out.set(txtB, kwB.length + 5);
  return out;
}

export function decodeTextChunk(data) {
  const zero = data.indexOf(0);
  return zero < 0 ? null : { keyword: decodeLatin1(data.subarray(0, zero)), text: decodeLatin1(data.subarray(zero + 1)) };
}

function decodeZTxtChunk(sub) {
  const z1 = sub.indexOf(0);
  if (z1 <= 0 || z1 + 2 > sub.length || sub[z1 + 1] !== 0) return null;
  try {
    const inflated = inflateZlibSync(sub.subarray(z1 + 2));
    return { keyword: decodeLatin1(sub.subarray(0, z1)), text: decodeLatin1(inflated) };
  } catch {
    return null;
  }
}

function decodeITxtChunk(sub) {
  const z1 = sub.indexOf(0);
  if (z1 <= 0 || z1 + 2 >= sub.length) return null;
  const compFlag = sub[z1 + 1], compMethod = sub[z1 + 2];
  if ((compFlag !== 0 && compFlag !== 1) || compMethod !== 0) return null;
  const z2 = sub.indexOf(0, z1 + 3), z3 = z2 >= 0 ? sub.indexOf(0, z2 + 1) : -1;
  if (z3 < 0) return null;
  try {
    const payload = compFlag === 1 ? inflateZlibSync(sub.subarray(z3 + 1)) : sub.subarray(z3 + 1);
    return { keyword: decodeLatin1(sub.subarray(0, z1)), text: textDecoder.decode(payload) };
  } catch {
    return null;
  }
}

function repairOrSliceChunk(bytes, off, typeOff, crcOff, end) {
  const actualCrc = crc32(bytes.subarray(typeOff, crcOff));
  if (readUint32(bytes, crcOff) === actualCrc) return bytes.subarray(off, end);
  const rep = bytes.slice(off, end);
  writeUint32(rep, rep.length - 4, actualCrc);
  return rep;
}

export function rewriteTextChunks(bytes, { set = {}, setITxt = {}, remove = [], caseInsensitive = false } = {}) {
  assertPng(bytes);
  const normKey = (k) => (caseInsensitive ? String(k || "").toLowerCase() : String(k || ""));
  const removeSet = new Set(remove.map(normKey)), setEntries = Object.entries(set), setITxtEntries = Object.entries(setITxt);
  for (const [kw] of setEntries) removeSet.add(normKey(kw));
  for (const [kw] of setITxtEntries) removeSet.add(normKey(kw));
  const rawParts = [PNG_SIGNATURE];
  let iendPart = null;
  let itxtInserted = false;
  for (let off = PNG_SIGNATURE.length; off + 12 <= bytes.length;) {
    const len = readUint32(bytes, off), typeOff = off + 4, dataOff = off + 8, crcOff = dataOff + len, end = crcOff + 4;
    if (end > bytes.length) throw new Error("PNG chunk exceeds file length");
    const type = readType(bytes, typeOff);
    if (type === "IEND") { iendPart = repairOrSliceChunk(bytes, off, typeOff, crcOff, end); break; }
    let skip = false;
    if (type === "tEXt") {
      const kw = decodeTextChunk(bytes.subarray(dataOff, crcOff))?.keyword;
      if (kw !== undefined) skip = removeSet.has(normKey(kw));
    } else if (type === "iTXt" || type === "zTXt") {
      const sub = bytes.subarray(dataOff, crcOff), z1 = sub.indexOf(0);
      if (z1 > 0) skip = removeSet.has(normKey(decodeLatin1(sub.subarray(0, z1))));
    }
    if (!skip) {
      rawParts.push(repairOrSliceChunk(bytes, off, typeOff, crcOff, end));
      if (type === "IHDR" && setITxtEntries.length && !itxtInserted) {
        for (const [kw, txt] of setITxtEntries) rawParts.push(encodePngChunk("iTXt", encodeITxtChunk(kw, txt)));
        itxtInserted = true;
      }
    }
    off = end;
  }
  for (const [kw, txt] of setEntries) rawParts.push(encodePngChunk("tEXt", encodeTextChunk(kw, txt)));
  if (!itxtInserted) {
    for (const [kw, txt] of setITxtEntries) rawParts.push(encodePngChunk("iTXt", encodeITxtChunk(kw, txt)));
  }
  rawParts.push(iendPart || encodePngChunk("IEND", new Uint8Array()));
  return concatBytes(rawParts);
}

export function findTextChunks(bytes, keywords = [], { caseInsensitive = false } = {}) {
  assertPng(bytes);
  const wantedMap = new Map();
  for (const k of keywords) {
    const lk = caseInsensitive ? String(k).toLowerCase() : String(k);
    if (!wantedMap.has(lk)) wantedMap.set(lk, String(k));
  }
  const found = {};
  let remaining = wantedMap.size;
  if (!remaining) return found;
  for (let off = PNG_SIGNATURE.length; off + 12 <= bytes.length;) {
    const len = readUint32(bytes, off), typeOff = off + 4, dataOff = off + 8, crcOff = dataOff + len;
    if (crcOff + 4 > bytes.length) throw new Error("PNG chunk exceeds file length");
    const b0 = bytes[typeOff], b1 = bytes[typeOff + 1], b2 = bytes[typeOff + 2], b3 = bytes[typeOff + 3];
    const isText = b0 === 116 && b1 === 69 && b2 === 88 && b3 === 116;
    const isITxt = b0 === 105 && b1 === 84 && b2 === 88 && b3 === 116;
    const isZTxt = b0 === 122 && b1 === 84 && b2 === 88 && b3 === 116;
    if (isText || isITxt || isZTxt) {
      const sub = bytes.subarray(dataOff, crcOff);
      const z1 = sub.indexOf(0);
      if (z1 > 0) {
        const kw = decodeLatin1(sub.subarray(0, z1));
        const lookupKey = caseInsensitive ? kw.toLowerCase() : kw;
        const targetKey = wantedMap.get(lookupKey);
        if (targetKey !== undefined && found[targetKey] === undefined && readUint32(bytes, crcOff) === crc32(bytes.subarray(typeOff, crcOff))) {
          const decoded = isText ? decodeTextChunk(sub) : (isITxt ? decodeITxtChunk(sub) : decodeZTxtChunk(sub));
          if (decoded) {
            found[targetKey] = decoded.text;
            if (--remaining === 0) break;
          }
        }
      }
    } else if (b0 === 73 && b1 === 69 && b2 === 78 && b3 === 68) break;
    off = crcOff + 4;
  }
  return found;
}

export const upsertTextChunk = (bytes, keyword, text) => rewriteTextChunks(bytes, { set: { [keyword]: text } });
export const removeTextChunk = (bytes, keyword) => rewriteTextChunks(bytes, { remove: [keyword] });
export const findTextChunk = (bytes, keyword) => findTextChunks(bytes, [keyword])[keyword] || "";
