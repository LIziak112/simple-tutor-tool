import { crc32, deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SCANLINE_BYTES = 64 * 1024 * 1024;
const MAX_PIXELS = 32 * 1024 * 1024;
const MAX_DIMENSION = 32768;
const MAX_CHUNKS = 16384;
const PAPER_RGB = [241, 239, 233] as const;
const DEFAULT_INK_RGBA = [28, 27, 26, 1] as const;
const MIN_CANVAS_HEIGHT = 400;
const MAX_CANVAS_HEIGHT = 3000;
const BOTTOM_PADDING_PX = 24;

export interface InkRasterPoint {
  readonly x: number;
  readonly y: number;
  readonly p?: number;
  readonly t?: number;
}

export interface InkRasterStroke {
  readonly id?: string;
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly InkRasterPoint[];
  readonly deleted?: boolean;
}

const COLOR_TYPES = new Map([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { channels: 3, depths: [8, 16] }],
  [3, { channels: 1, depths: [1, 2, 4, 8] }],
  [4, { channels: 2, depths: [8, 16] }],
  [6, { channels: 4, depths: [8, 16] }],
]);

const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;

function readHeader(data: Buffer) {
  if (data.length !== 13) return null;
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const depth = data.readUInt8(8);
  const color = data.readUInt8(9);
  const interlace = data.readUInt8(12);
  const format = COLOR_TYPES.get(color);
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS
    || !format?.depths.includes(depth) || data[10] !== 0 || data[11] !== 0 || interlace > 1) return null;
  return { width, height, depth, color, channels: format.channels, interlace };
}

type PngHeader = NonNullable<ReturnType<typeof readHeader>>;

function paeth(left: number, above: number, corner: number): number {
  const prediction = left + above - corner;
  const dl = Math.abs(prediction - left);
  const da = Math.abs(prediction - above);
  const dc = Math.abs(prediction - corner);
  if (dl <= da && dl <= dc) return left;
  return da <= dc ? above : corner;
}

function decodeIndexedRow(row: Buffer, previous: Buffer | undefined, filter: number, width: number, depth: number, colors: number) {
  // For an indexed PNG, the filter operates on bytes even when indices are packed into sub-byte pixels.
  for (let offset = 0; filter !== 0 && offset < row.length; offset++) {
    const left = row[offset - 1] ?? 0;
    const above = previous?.[offset] ?? 0;
    const corner = previous?.[offset - 1] ?? 0;
    let predictor: number;
    switch (filter) {
      case 1: predictor = left; break;
      case 2: predictor = above; break;
      case 3: predictor = (left + above) >>> 1; break;
      default: predictor = paeth(left, above, corner); break;
    }
    row.writeUInt8((row.readUInt8(offset) + predictor) & 255, offset);
  }
  const mask = (1 << depth) - 1;
  for (let pixel = 0; pixel < width; pixel++) {
    const bit = pixel * depth;
    if (((row.readUInt8(bit >>> 3) >>> (8 - depth - (bit & 7))) & mask) >= colors) return false;
  }
  return true;
}

function hasCompleteImage(header: PngHeader, data: readonly Buffer[], paletteSize: number): boolean {
  const { width, height, interlace, depth, channels, color } = header;
  const geometry = interlace === 1 ? ADAM7 : [[0, 0, 1, 1]] as const;
  const passes = geometry.flatMap(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx);
    const rows = Math.ceil((height - y) / dy);
    return columns > 0 && rows > 0 ? [{ columns, rows, stride: Math.ceil(columns * channels * depth / 8) + 1 }] : [];
  });
  const byteCount = passes.reduce((total, pass) => total + pass.rows * pass.stride, 0);
  if (byteCount > MAX_SCANLINE_BYTES) return false;
  const compressed = Buffer.concat(data);
  let decoded: Buffer;
  try {
    // The Node types only describe the Buffer overload. Validate the info result at the boundary.
    const result: unknown = inflateSync(compressed, { maxOutputLength: byteCount, info: true });
    if (!result || typeof result !== 'object' || !('buffer' in result) || !Buffer.isBuffer(result.buffer)
      || !('engine' in result) || !result.engine || typeof result.engine !== 'object'
      || !('bytesWritten' in result.engine) || result.engine.bytesWritten !== compressed.length
      || result.buffer.length !== byteCount) return false;
    decoded = result.buffer;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (
      error.code === 'Z_DATA_ERROR' || error.code === 'Z_BUF_ERROR' || error.code === 'Z_NEED_DICT'
      || error.code === 'ERR_BUFFER_TOO_LARGE'
    )) return false;
    throw error;
  }

  let offset = 0;
  for (const pass of passes) {
    let previous: Buffer | undefined;
    for (let n = 0; n < pass.rows; n++, offset += pass.stride) {
      const filter = decoded.readUInt8(offset);
      if (filter > 4) return false;
      // Every residual sample is legal for direct color. Indexed color also needs palette bounds checked.
      if (color === 3) {
        const row = decoded.subarray(offset + 1, offset + pass.stride);
        if (!decodeIndexedRow(row, previous, filter, pass.columns, depth, paletteSize)) return false;
        previous = row;
      }
    }
  }
  return true;
}

/** Check that original PNG pixels can be decoded without reallocating a full RGBA raster. */
export function readableInkPngSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length > MAX_FILE_BYTES || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  let header: PngHeader | null = null;
  let paletteSize = 0;
  let imageEnded = false;
  const image: Buffer[] = [];
  let offset = SIGNATURE.length;
  for (let chunks = 0; chunks < MAX_CHUNKS && offset + 12 <= bytes.length; chunks++) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) return null;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)
      || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return null;
    const payload = bytes.subarray(offset + 8, end);
    offset = end + 4;

    if (!header) {
      if (type !== 'IHDR') return null;
      header = readHeader(payload);
      if (!header) return null;
      continue;
    }
    if (type === 'IDAT') {
      if (imageEnded || header.color === 3 && !paletteSize) return null;
      image.push(payload);
      continue;
    }
    if (image.length > 0) imageEnded = true;
    if (type === 'IEND') {
      if (size !== 0 || offset !== bytes.length || !imageEnded || !hasCompleteImage(header, image, paletteSize)) return null;
      return { width: header.width, height: header.height };
    }
    if (type === 'PLTE') {
      if (paletteSize || imageEnded || !size || size > 768 || size % 3 !== 0 || header.color === 0 || header.color === 4) return null;
      paletteSize = size / 3;
      if (header.color === 3 && paletteSize > 2 ** header.depth) return null;
    } else if (type.charCodeAt(0) < 97) {
      // An unknown critical chunk makes the image unsafe to interpret.
      return null;
    }
  }
  return null;
}

function parseCssColor(raw: string): readonly [number, number, number, number] {
  const s = raw.trim();
  const hex = /^#([0-9a-fA-F]{3,8})$/.exec(s)?.[1];
  if (hex) {
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]!, 16) * 17;
      const g = parseInt(hex[1]!, 16) * 17;
      const b = parseInt(hex[2]!, 16) * 17;
      const a = hex.length === 4 ? (parseInt(hex[3]!, 16) * 17) / 255 : 1;
      return [r, g, b, a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
  }
  const rgbMatch = /^rgba?\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?))?\s*\)$/i.exec(s);
  if (rgbMatch) {
    const clampByte = (v: string) => Math.max(0, Math.min(255, Math.round(Number(v))));
    const a = rgbMatch[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(rgbMatch[4])));
    return [clampByte(rgbMatch[1]!), clampByte(rgbMatch[2]!), clampByte(rgbMatch[3]!), a];
  }
  return DEFAULT_INK_RGBA;
}

function makePngChunk(type: string, payload: Buffer): Buffer {
  const buf = Buffer.allocUnsafe(12 + payload.length);
  buf.writeUInt32BE(payload.length, 0);
  buf.write(type, 4, 4, 'latin1');
  payload.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, 8 + payload.length)), 8 + payload.length);
  return buf;
}

function encodeRgbPng(rgb: Buffer, width: number, height: number): Buffer {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const raw = Buffer.allocUnsafe(height * stride);
  raw[0] = 0;
  rgb.copy(raw, 1, 0, rowBytes);
  for (let y = 1; y < height; y++) {
    const dstRow = y * stride;
    const srcRow = y * rowBytes;
    const prevRow = srcRow - rowBytes;
    raw[dstRow] = 2;
    for (let i = 0; i < rowBytes; i++) {
      raw[dstRow + 1 + i] = (rgb[srcRow + i]! - rgb[prevRow + i]!) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([SIGNATURE, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

function simplifyJitterPoints(points: readonly InkRasterPoint[]): readonly InkRasterPoint[] {
  if (points.length <= 2) return points;
  const out: InkRasterPoint[] = [points[0]!];
  let prev = points[0]!;
  for (let i = 1; i < points.length - 1; i++) {
    const pt = points[i]!;
    const dx = pt.x - prev.x;
    const dy = pt.y - prev.y;
    if (dx * dx + dy * dy >= 0.25) {
      out.push(pt);
      prev = pt;
    }
  }
  out.push(points[points.length - 1]!);
  return out;
}

/** Deterministically rasterize active atrament ink strokes onto a warm-paper 8-bit RGB PNG. */
export function renderAtramentInkPng(
  strokes: readonly InkRasterStroke[],
  logicalWidth = 1000,
  deleted?: readonly { readonly id?: string }[],
): { pngBytes: Buffer; width: number; height: number } {
  const deletedIds = new Set(
    (deleted ?? []).map((d) => d.id).filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const active = strokes.filter(
    (s) => s.points.length > 0 && (s as { readonly deleted?: unknown }).deleted !== true && !(s.id && deletedIds.has(s.id)),
  );
  const width = Math.max(1, Math.min(MAX_DIMENSION, Math.floor(logicalWidth)));
  let maxExtentY = 0;
  for (const s of active) {
    const radius = Math.max(0.5, s.weight * 0.5);
    for (const pt of s.points) {
      if (Number.isFinite(pt.y)) {
        const bottom = pt.y + radius + BOTTOM_PADDING_PX;
        if (bottom > maxExtentY) maxExtentY = bottom;
      }
    }
  }
  const height = Math.min(MAX_CANVAS_HEIGHT, Math.max(MIN_CANVAS_HEIGHT, Math.ceil(maxExtentY)));
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = PAPER_RGB[0];
    rgb[i + 1] = PAPER_RGB[1];
    rgb[i + 2] = PAPER_RGB[2];
  }
  if (active.length === 0) {
    return { pngBytes: encodeRgbPng(rgb, width, height), width, height };
  }

  const cov = new Uint8Array(width * height);
  for (const stroke of active) {
    const pts = simplifyJitterPoints(stroke.points);
    const radius = Math.max(0.5, Math.min(100, stroke.weight * 0.5));
    const reach = radius + 0.75;
    const [cr, cg, cb, ca] = parseCssColor(stroke.color);
    const strokeAlpha = Math.max(0, Math.min(1, (stroke.tool === 'highlighter' ? 0.35 : 1) * ca));
    if (strokeAlpha <= 0) continue;

    let dirtyMinX = width;
    let dirtyMaxX = -1;
    let dirtyMinY = height;
    let dirtyMaxY = -1;
    const segCount = Math.max(1, pts.length - 1);

    for (let si = 0; si < segCount; si++) {
      const a = pts[si]!;
      const b = pts[pts.length === 1 ? 0 : si + 1]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - reach));
      const y1 = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y) + reach));
      if (y0 > y1) continue;

      for (let y = y0; y <= y1; y++) {
        const py = y + 0.5;
        let x0: number;
        let x1: number;
        if (Math.abs(dy) < 1e-6) {
          x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - reach));
          x1 = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x) + reach));
        } else {
          const t1 = (py - reach - a.y) / dy;
          const t2 = (py + reach - a.y) / dy;
          const tLow = Math.max(0, Math.min(t1, t2));
          const tHigh = Math.min(1, Math.max(t1, t2));
          if (tLow > tHigh) continue;
          const xa = a.x + tLow * dx;
          const xb = a.x + tHigh * dx;
          x0 = Math.max(0, Math.floor(Math.min(xa, xb) - reach));
          x1 = Math.min(width - 1, Math.ceil(Math.max(xa, xb) + reach));
        }
        if (x0 > x1) continue;
        const rowOffset = y * width;
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          const proj = lenSq > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq)) : 0;
          const qx = a.x + proj * dx - px;
          const qy = a.y + proj * dy - py;
          const dist = Math.sqrt(qx * qx + qy * qy);
          if (dist >= reach) continue;
          const covByte = Math.round(Math.max(0, Math.min(1, radius + 0.5 - dist)) * 255);
          if (covByte > 0) {
            const idx = rowOffset + x;
            if (covByte > cov[idx]!) cov[idx] = covByte;
            if (x < dirtyMinX) dirtyMinX = x;
            if (x > dirtyMaxX) dirtyMaxX = x;
            if (y < dirtyMinY) dirtyMinY = y;
            if (y > dirtyMaxY) dirtyMaxY = y;
          }
        }
      }
    }

    if (dirtyMinX <= dirtyMaxX && dirtyMinY <= dirtyMaxY) {
      for (let y = dirtyMinY; y <= dirtyMaxY; y++) {
        const rowOffset = y * width;
        for (let x = dirtyMinX; x <= dirtyMaxX; x++) {
          const idx = rowOffset + x;
          const c = cov[idx]!;
          if (c === 0) continue;
          cov[idx] = 0;
          const aMix = (c / 255) * strokeAlpha;
          const inv = 1 - aMix;
          const pIdx = idx * 3;
          rgb[pIdx] = Math.round(rgb[pIdx]! * inv + cr * aMix);
          rgb[pIdx + 1] = Math.round(rgb[pIdx + 1]! * inv + cg * aMix);
          rgb[pIdx + 2] = Math.round(rgb[pIdx + 2]! * inv + cb * aMix);
        }
      }
    }
  }

  return { pngBytes: encodeRgbPng(rgb, width, height), width, height };
}
