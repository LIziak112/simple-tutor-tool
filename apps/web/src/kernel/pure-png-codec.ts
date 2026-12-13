/**
 * 零外部依赖纯前端 RFC-1950 / RFC-1951 / RFC-2083 RGB PNG 编码与 IHDR 头校验工具。
 * 采用 Up-filter (filter=2) + Fixed Huffman 258 字节游程压缩，通过服务端 `readableInkPngSize` 全量结构校验。
 */

export const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10] as const;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(buf: Uint8Array, start = 0, end = buf.length): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = ((CRC32_TABLE[(crc ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32Bytes(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  const mod = 65521;
  let i = 0;
  while (i < buf.length) {
    const end = Math.min(buf.length, i + 5552);
    while (i < end) {
      a += buf[i] ?? 0;
      b += a;
      i += 1;
    }
    a %= mod;
    b %= mod;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32BE(out: Uint8Array, offset: number, val: number): void {
  out[offset] = (val >>> 24) & 0xff;
  out[offset + 1] = (val >>> 16) & 0xff;
  out[offset + 2] = (val >>> 8) & 0xff;
  out[offset + 3] = val & 0xff;
}

function deflateZlibFixedRle(raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length + Math.ceil(raw.length / 8) + 64);
  out[0] = 0x78;
  out[1] = 0x01;
  let bytePos = 2;
  let bitBuf = 0;
  let bitCount = 0;

  const pushLsbBits = (val: number, bits: number): void => {
    bitBuf |= val << bitCount;
    bitCount += bits;
    while (bitCount >= 8) {
      out[bytePos] = bitBuf & 0xff;
      bytePos += 1;
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  const pushMsbCode = (code: number, bits: number): void => {
    for (let b = bits - 1; b >= 0; b -= 1) {
      pushLsbBits((code >>> b) & 1, 1);
    }
  };

  const emitLiteral = (lit: number): void => {
    if (lit <= 143) pushMsbCode(0x30 + lit, 8);
    else pushMsbCode(0x190 + (lit - 144), 9);
  };

  // BFINAL=1, BTYPE=01 (Fixed Huffman)
  pushLsbBits(1, 1);
  pushLsbBits(1, 2);

  let i = 0;
  const len = raw.length;
  while (i < len) {
    const prev = i > 0 ? raw[i - 1] : -1;
    if (i > 0 && raw[i] === prev && i + 258 <= len) {
      let run = 0;
      while (run < 258 && raw[i + run] === prev) run += 1;
      if (run === 258) {
        pushMsbCode(0xc5, 8);
        pushMsbCode(0x00, 5);
        i += 258;
        continue;
      }
    }
    emitLiteral(raw[i] ?? 0);
    i += 1;
  }

  pushMsbCode(0x00, 7);
  if (bitCount > 0) {
    out[bytePos] = bitBuf & 0xff;
    bytePos += 1;
  }

  writeU32BE(out, bytePos, adler32Bytes(raw));
  bytePos += 4;
  return out.subarray(0, bytePos);
}

function makePngChunk(typeAscii: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + payload.length);
  writeU32BE(chunk, 0, payload.length);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = typeAscii.charCodeAt(i) & 0xff;
  }
  chunk.set(payload, 8);
  writeU32BE(chunk, 8 + payload.length, crc32Bytes(chunk, 4, 8 + payload.length));
  return chunk;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    let binary = '';
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j] ?? 0);
    }
    parts.push(binary);
  }
  return btoa(parts.join(''));
}

export function encodeRgbPixelsToPng(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const scanlines = new Uint8Array(height * stride);
  scanlines[0] = 0;
  scanlines.set(rgb.subarray(0, rowBytes), 1);
  for (let y = 1; y < height; y += 1) {
    const dst = y * stride;
    const src = y * rowBytes;
    const prev = src - rowBytes;
    scanlines[dst] = 2;
    for (let x = 0; x < rowBytes; x += 1) {
      scanlines[dst + 1 + x] = ((rgb[src + x] ?? 0) - (rgb[prev + x] ?? 0)) & 0xff;
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', deflateZlibFixedRle(scanlines));
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const total = PNG_MAGIC.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
  const png = new Uint8Array(total);
  png.set(PNG_MAGIC, 0);
  let pos = PNG_MAGIC.length;
  png.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  png.set(idatChunk, pos);
  pos += idatChunk.length;
  png.set(iendChunk, pos);
  return png;
}

export function readPngHeaderFromBase64(
  base64Body: string,
): { readonly width: number; readonly height: number; readonly byteSize: number } | null {
  const clean = base64Body.replace(/\s+/g, '');
  if (clean.length < 32 || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    return null;
  }
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const byteSize = Math.floor((clean.length * 3) / 4) - pad;
  if (byteSize < 33) return null;
  try {
    const head = atob(clean.slice(0, 36));
    if (head.length < 24) return null;
    for (let i = 0; i < PNG_MAGIC.length; i += 1) {
      if (head.charCodeAt(i) !== PNG_MAGIC[i]) return null;
    }
    if (head.slice(12, 16) !== 'IHDR') return null;
    const width =
      ((head.charCodeAt(16) << 24) |
        (head.charCodeAt(17) << 16) |
        (head.charCodeAt(18) << 8) |
        head.charCodeAt(19)) >>>
      0;
    const height =
      ((head.charCodeAt(20) << 24) |
        (head.charCodeAt(21) << 16) |
        (head.charCodeAt(22) << 8) |
        head.charCodeAt(23)) >>>
      0;
    if (width <= 0 || height <= 0) return null;
    return { width, height, byteSize };
  } catch {
    return null;
  }
}
